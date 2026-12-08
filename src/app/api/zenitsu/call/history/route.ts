import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";

/**
 * STEP 8 — call history.
 *
 * Scoping is the database's job, not this route's: `nextvo_call_history` filters on
 * `auth.uid()` itself, so a bug here cannot widen what comes back. This route validates
 * input and shapes the response, nothing more.
 */

export const dynamic = "force-dynamic";

const querySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

export async function GET(request: Request) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const params = new URL(request.url).searchParams;
  const parsed = querySchema.safeParse({
    q: params.get("q") ?? undefined,
    limit: params.get("limit") ?? undefined,
    offset: params.get("offset") ?? undefined,
  });
  if (!parsed.success) return json({ error: "That search is not valid." }, 400);

  // Swept before reading: a call abandoned by a crashed browser blocks that admin from
  // starting another one, and the history page is exactly where they would come to ask why.
  const sweep = await context.supabase.rpc("nextvo_call_sweep_abandoned", { p_grace_minutes: 20 });
  if (sweep.error) {
    // A failed sweep is not a failed read: history is still worth showing.
    console.error("[zenitsu/call/history] sweep failed", { code: sweep.error.code });
  }

  const { data, error } = await context.supabase.rpc("nextvo_call_history", {
    p_query: parsed.data.q ?? null,
    p_limit: parsed.data.limit,
    p_offset: parsed.data.offset,
  });
  if (error) {
    console.error("[zenitsu/call/history] failed", { code: error.code, message: error.message });
    return json({ error: "Call history could not be loaded." }, 500);
  }

  const calls = (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endedReason: row.ended_reason,
    note: row.note,
    // Counts arrive as strings from Postgres bigint.
    turnCount: Number(row.turn_count ?? 0),
    openingLine: row.opening_line,
    swept: typeof sweep.data === "number" ? sweep.data : 0,
  }));

  return json({
    calls,
    // `limit + 1` is not requested, so this is an inference: a full page means there is
    // probably more. Erring toward showing the link costs a click; the other way hides calls.
    hasMore: calls.length === parsed.data.limit,
    query: parsed.data.q ?? null,
  });
}
