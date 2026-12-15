import type { NextRequest } from "next/server";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isCallId } from "@/lib/server/mobile/validation";
import { ensureCallSummary } from "@/lib/server/mobile/summaries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/mobile/calls/{id}/summary — summarise a finished call, once.
 *
 * Called by the app right after a call ends (or when a history entry is opened), never
 * on a timer. If the call already has a summary it is returned without spending a
 * provider call; a live call or an empty call is refused with a stated reason instead of
 * storing an empty summary.
 */

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const { id } = await params;
  if (!isCallId(id)) return json({ error: "That call id is not valid." }, 400);

  const result = await ensureCallSummary(context.supabase, id);

  if (result.status === "existing" || result.status === "created") {
    const row = result.summary as Record<string, unknown>;
    return json({
      status: result.status,
      summary: {
        id: row.id,
        summary: row.summary,
        followUps: Array.isArray(row.follow_ups) ? row.follow_ups : [],
        provider: row.provider,
        model: row.model,
        createdAt: row.created_at,
      },
    });
  }

  if (result.status === "skipped") {
    // "does not exist" is a 404; a live or empty call is a stated 409 with its reason.
    const missing = /does not exist/i.test(result.message);
    return json({ error: result.message }, missing ? 404 : 409);
  }

  const status = result.failure === "read_failed" ? 500 : result.failure === "budget_exhausted" ? 429 : 502;
  return json({ error: result.message, failure: result.failure }, status);
}
