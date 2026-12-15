import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { mobileListQuery } from "@/lib/server/mobile/validation";

/**
 * GET /api/mobile/calls/history — the Call history screen's list.
 *
 * Scoping is the database's job: nextvo_call_history_mobile filters on auth.uid() and
 * re-checks admin rights inside Postgres, so a bug here cannot widen what comes back.
 * The response includes direction (incoming/outgoing), status (including missed,
 * declined and failed), timestamps and the stored summary for each call.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  let parsed: ReturnType<typeof mobileListQuery.parse>;
  try {
    parsed = mobileListQuery.parse({
      q: new URL(request.url).searchParams.get("q") ?? undefined,
      limit: new URL(request.url).searchParams.get("limit") ?? undefined,
      offset: new URL(request.url).searchParams.get("offset") ?? undefined,
    });
  } catch {
    return json({ error: "That search is not valid." }, 400);
  }

  // Close out calls abandoned by a crashed app so history is accurate and the
  // one-live-call rule does not block the owner from calling again.
  const sweep = await context.supabase.rpc("nextvo_call_sweep_abandoned", { p_grace_minutes: 20 });
  if (sweep.error) console.error("[mobile/calls/history] sweep failed", { code: sweep.error.code });

  const { data, error } = await context.supabase.rpc("nextvo_call_history_mobile", {
    p_query: parsed.q ?? null,
    p_limit: parsed.limit,
    p_offset: parsed.offset,
  });
  if (error) {
    console.error("[mobile/calls/history] failed", { code: error.code, message: error.message });
    const missing = /does not exist|not find the function/i.test(error.message);
    return json(
      {
        error: missing
          ? "Call history is not set up. Apply supabase/migrations/20261215100000_nextvo_zenitsu_mobile.sql."
          : "Call history could not be loaded.",
      },
      500,
    );
  }

  const calls = (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id,
    status: row.status,
    direction: row.direction,
    transport: row.transport,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endedReason: row.ended_reason,
    ringReason: row.ring_reason,
    note: row.note,
    turnCount: Number(row.turn_count ?? 0),
    openingLine: row.opening_line,
    summary: row.summary ?? null,
    followUps: Array.isArray(row.follow_ups) ? row.follow_ups : [],
  }));

  return json({
    calls,
    hasMore: calls.length === parsed.limit,
    query: parsed.q ?? null,
  });
}
