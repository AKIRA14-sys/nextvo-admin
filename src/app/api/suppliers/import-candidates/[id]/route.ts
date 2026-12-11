import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid } from "@/lib/server/zenitsu/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Deciding a supplier import candidate.
 *
 * The decision goes through `nextvo_decide_import_candidate`, a definer function with an
 * admin guard that:
 *   - refuses a second decision on the same candidate (once-only);
 *   - on approval, raises a row in the existing `nextvo_zenitsu_approvals` queue.
 *
 * Approving here does NOT add a product to the catalogue. Importing a product is an
 * approval-required, manual action (registered in `nextvo_zenitsu_action_registry`), so
 * approval raises a request a human then carries out and records — the same path every
 * other binding action takes.
 */

type Params = { params: Promise<{ id: string }> };

const schema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(1000).optional(),
});

export async function POST(request: NextRequest, { params }: Params) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That candidate id is not valid." }, 400);

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return json({ error: "A decision needs an approve flag." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_decide_import_candidate", {
    p_id: id,
    p_approve: parsed.data.approve,
    p_note: parsed.data.note ?? "",
  });
  if (error) {
    // Already-decided is a conflict, not a server error; say which.
    const already = /already been decided/i.test(error.message);
    return json({ error: error.message }, already ? 409 : 500);
  }

  return json({ candidate: data });
}
