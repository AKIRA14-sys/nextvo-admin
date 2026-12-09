import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";

/**
 * The ringing surface: is anything ringing at me, and what do I do about it.
 *
 * This is a pull rather than a push because the browser already has a reliable way to know
 * when to look — Supabase Realtime on `nextvo_call_sessions`, plus the dispatch poll. A
 * dedicated websocket per admin would be a second delivery mechanism to keep alive, and
 * the first one is already proven in this dashboard.
 *
 * Every state change is a definer function, so the transitions are checked in Postgres and
 * not by a condition in a page.
 */

export const dynamic = "force-dynamic";

const actionSchema = z.object({
  callId: z.string().uuid(),
  action: z.enum(["answer", "decline", "missed"]),
});

/** GET — the call currently ringing for this admin, if any. */
export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  // Expired rings are not "still ringing". Resolving them first means the owner is never
  // shown an Answer button for a call that already timed out.
  await context.supabase.rpc("nextvo_call_mark_missed", { p_call_id: null }).then(
    () => undefined,
    () => undefined,
  );

  const { data, error } = await context.supabase
    .from("nextvo_incoming_calls")
    .select("id, status, ring_reason, opening_message, started_at, ring_expires_at, product_name")
    .eq("status", "ringing")
    .order("started_at", { ascending: false })
    .limit(1);

  if (error) {
    console.error("[zenitsu/call/ring] read failed", { code: error.code });
    return json({ error: "Incoming calls could not be read." }, 500);
  }

  const ringing = data?.[0] ?? null;
  return json({ call: ringing });
}

/** POST — answer, decline, or report that this browser let the ring expire. */
export async function POST(request: Request) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "A call id and an action are required." }, 400);
  }

  const parsed = actionSchema.safeParse(raw);
  if (!parsed.success) return json({ error: "A call id and an action are required." }, 400);

  const { callId, action } = parsed.data;

  if (action === "answer") {
    const { data, error } = await context.supabase.rpc("nextvo_call_answer", { p_call_id: callId });
    if (error) {
      // Expired, already answered, or not theirs — one message for all three.
      return json({ error: "That call is no longer ringing." }, 409);
    }
    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    return json({
      call: row
        ? {
            id: row.id,
            status: row.status,
            openingMessage: row.opening_message,
            startedAt: row.started_at,
          }
        : null,
    });
  }

  if (action === "decline") {
    const { error } = await context.supabase.rpc("nextvo_call_decline", { p_call_id: callId });
    if (error) return json({ error: "That call is no longer ringing." }, 409);
    return json({ declined: true });
  }

  // The browser's own ring timer expired. Idempotent by design: the server sweep may have
  // already done this, and racing it is expected rather than exceptional.
  const { error } = await context.supabase.rpc("nextvo_call_mark_missed", { p_call_id: callId });
  if (error) {
    console.error("[zenitsu/call/ring] missed sweep failed", { message: error.message });
  }
  return json({ missed: true });
}
