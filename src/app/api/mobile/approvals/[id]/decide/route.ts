import { z } from "zod";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isCallId, parseMobileBody } from "@/lib/server/mobile/validation";

/**
 * POST /api/mobile/approvals/{id}/decide — the owner approves or rejects a request.
 *
 * This is a human decision, made from the owner's phone with their own bearer session.
 * The route never decides on the assistant's behalf: no tool and no server-side engine
 * can reach it, and the underlying `nextvo_zenitsu_decide_approval` RPC resolves
 * `auth.uid()` from the caller's own JWT. The app is not trusted to know the current
 * state — the request is re-read here first, and the RPC itself only updates a row that
 * is still `pending`, so two devices showing the same card cannot both win. A second
 * attempt is a 409, which the app shows as "already decided" and refreshes.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const decideSchema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(500).optional(),
});

export async function POST(request: Request, { params }: Params) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const { id } = await params;
  if (!isCallId(id)) return json({ error: "That request id is not valid." }, 400);

  const parsed = await parseMobileBody(request, decideSchema);
  if (!parsed.ok) return parsed.response;
  const { approve, note } = parsed.data;

  // Re-read before deciding: the card on the phone may be stale.
  const current = await context.supabase
    .from("nextvo_zenitsu_approvals")
    .select("id,status")
    .eq("id", id)
    .maybeSingle();

  if (current.error) {
    console.error("[mobile/approvals/decide] read failed", { code: current.error.code });
    return json({ error: "That request could not be read." }, 500);
  }
  if (!current.data) return json({ error: "That request does not exist." }, 404);
  if ((current.data as { status: string }).status !== "pending") {
    return json(
      { error: "That approval request is not pending. It may already have been decided.", status: "conflict" },
      409,
    );
  }

  const { data, error } = await context.supabase.rpc("nextvo_zenitsu_decide_approval", {
    p_id: id,
    p_approve: approve,
    p_note: note && note.length > 0 ? note : null,
  });

  if (error) {
    // The RPC raises when the row is no longer pending (another device won the race) or
    // when admin rights are missing. Both are client-visible conflicts, not server faults.
    const pending = /not pending|already/i.test(error.message);
    return json(
      {
        error: pending
          ? "That approval request is not pending. It may already have been decided."
          : "That decision could not be recorded.",
      },
      pending ? 409 : 500,
    );
  }

  const row = (Array.isArray(data) ? data[0] : data) as {
    id?: string;
    status?: string;
    decided_at?: string | null;
    decided_by?: string | null;
    decision_note?: string | null;
  } | null;

  const expected = approve ? "approved" : "rejected";
  if (!row || row.status !== expected) {
    return json({ error: "The request was not updated. It may already have been decided." }, 409);
  }

  return json({
    id: row.id ?? id,
    status: row.status,
    decided_at: row.decided_at ?? null,
    decided_by: row.decided_by ?? null,
    decision_note: row.decision_note ?? null,
  });
}
