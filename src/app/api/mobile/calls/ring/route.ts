import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { parseMobileBody } from "@/lib/server/mobile/validation";

/**
 * The ringing surface for the phone: is anything ringing at me, and answer/decline/miss.
 *
 * FCM is the fast path — a data message wakes the app and it calls this route to confirm
 * the call. Polling this route while the app is open is the floor, so a blocked push or
 * an OEM battery policy can delay a ring but not lose it while the app is running.
 *
 * The one state change that answers a call is nextvo_call_answer, which only moves a
 * session out of `ringing` and only before its expiry. Answering from two devices at
 * once is therefore refused by the database, not by the app.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RingingRow = {
  id: string;
  status: string;
  ring_reason: string | null;
  opening_message: string | null;
  started_at: string;
  ring_expires_at: string | null;
  product_name?: string | null;
  event_id?: string | null;
};

function ringView(row: RingingRow) {
  return {
    id: row.id,
    status: row.status,
    reason: row.ring_reason,
    openingMessage: row.opening_message,
    startedAt: row.started_at,
    expiresAt: row.ring_expires_at,
    productName: row.product_name ?? null,
  };
}

/** Resolves rings whose expiry has passed, so the owner is never shown an Answer button for a dead call. */
async function sweepExpiredRings(supabase: SupabaseClient): Promise<void> {
  try {
    const { data } = await supabase
      .from("nextvo_incoming_calls")
      .select("id")
      .eq("status", "ringing")
      .lte("ring_expires_at", new Date().toISOString());
    for (const row of (data ?? []) as Array<{ id: string }>) {
      await supabase.rpc("nextvo_call_mark_missed", { p_call_id: row.id });
    }
  } catch {
    // The sweep is housekeeping; a failure must not hide an incoming call.
  }
}

/** GET /api/mobile/calls/ring — the call ringing at this owner, if any. `?adopt=<id>` returns one without changing it. */
export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const adoptId = new URL(request.url).searchParams.get("adopt");
  if (adoptId) {
    const { data, error } = await context.supabase
      .from("nextvo_incoming_calls")
      .select("id, status, ring_reason, opening_message, started_at, ring_expires_at, product_name, event_id")
      .eq("id", adoptId)
      .maybeSingle();
    if (error) return json({ error: "That call could not be read." }, 500);
    const row = data as RingingRow | null;
    const adoptable = row && ["ringing", "connecting", "active"].includes(String(row.status));
    return json({ call: adoptable ? ringView(row) : null, status: row?.status ?? null });
  }

  await sweepExpiredRings(context.supabase);

  const { data, error } = await context.supabase
    .from("nextvo_incoming_calls")
    .select("id, status, ring_reason, opening_message, started_at, ring_expires_at, product_name")
    .eq("status", "ringing")
    .order("started_at", { ascending: false })
    .limit(1);

  if (error) {
    console.error("[mobile/calls/ring] read failed", { code: error.code });
    return json({ error: "Incoming calls could not be read." }, 500);
  }

  const ringing = ((data ?? []) as RingingRow[])[0] ?? null;
  return json({ call: ringing ? ringView(ringing) : null });
}

const actionSchema = z.object({
  callId: z.string().uuid(),
  action: z.enum(["answer", "decline", "missed"]),
});

/** POST — answer, decline, or report that the ring expired on this device. */
export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const parsed = await parseMobileBody(request, actionSchema);
  if (!parsed.ok) return parsed.response;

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
            direction: row.direction,
          }
        : null,
    });
  }

  if (action === "decline") {
    const { error } = await context.supabase.rpc("nextvo_call_decline", { p_call_id: callId });
    if (error) return json({ error: "That call is no longer ringing." }, 409);
    return json({ declined: true });
  }

  const { error } = await context.supabase.rpc("nextvo_call_mark_missed", { p_call_id: callId });
  if (error) console.error("[mobile/calls/ring] missed sweep failed", { message: error.message });
  return json({ missed: true });
}
