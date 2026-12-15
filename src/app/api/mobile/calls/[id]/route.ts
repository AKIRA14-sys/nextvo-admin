import type { NextRequest } from "next/server";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isCallId } from "@/lib/server/mobile/validation";
import { ensureCallSummary } from "@/lib/server/mobile/summaries";
import { isAuthorizedAdmin } from "@/lib/supabase/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/mobile/calls/{id} — one call with its transcript and summary.
 *
 * `nextvo_call_detail` returns null for a call that is not the caller's, so a guessed id
 * gets the same 404 as a nonexistent one and cannot confirm that it exists.
 *
 * With `?summarize=1`, a finished call that has a transcript but no summary is summarised
 * now through the same gateway and saved once. Without the flag this route never spends
 * a provider call; the app asks for a summary explicitly after hanging up or when the
 * history entry is opened.
 */

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const { id } = await params;
  if (!isCallId(id)) return json({ error: "That call id is not valid." }, 400);

  const summarize = request.nextUrl.searchParams.get("summarize") === "1";

  if (summarize) {
    const summaryResult = await ensureCallSummary(context.supabase, id);
    if (summaryResult.status === "failed" && summaryResult.failure === "read_failed") {
      return json({ error: "The call could not be read." }, 500);
    }
  }

  const { data, error } = await context.supabase.rpc("nextvo_call_detail", { p_id: id });
  if (error) {
    console.error("[mobile/calls/:id] detail failed", { code: error.code, message: error.message });
    return json({ error: "That call could not be loaded." }, 500);
  }
  if (!data) return json({ error: "That call does not exist." }, 404);

  const record = data as {
    session: Record<string, unknown>;
    turns: Array<Record<string, unknown>>;
    summary: Record<string, unknown> | null;
  };

  return json({
    call: {
      id: record.session.id,
      status: record.session.status,
      direction: record.session.direction,
      transport: record.session.transport,
      startedAt: record.session.started_at,
      endedAt: record.session.ended_at,
      endedReason: record.session.ended_reason,
      ringReason: record.session.ring_reason,
      openingMessage: record.session.opening_message,
      note: record.session.note,
    },
    turns: record.turns.map((turn) => ({
      seq: turn.seq,
      role: turn.role,
      content: turn.content,
      origin: turn.origin,
      atSeconds: turn.at_seconds === null || turn.at_seconds === undefined ? null : Number(turn.at_seconds),
      createdAt: turn.created_at,
    })),
    summary: record.summary
      ? {
          id: record.summary.id,
          summary: record.summary.summary,
          followUps: Array.isArray(record.summary.follow_ups) ? record.summary.follow_ups : [],
          provider: record.summary.provider,
          model: record.summary.model,
          createdAt: record.summary.created_at,
        }
      : null,
    // Never present a missing summary as an empty call; say whether it is pending.
    summaryPending: !record.summary && Boolean(record.session.ended_at) && record.turns.length > 0,
    canSummarize: isAuthorizedAdmin(context.user),
  });
}
