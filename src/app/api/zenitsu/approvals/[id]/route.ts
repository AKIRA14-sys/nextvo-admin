import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid } from "@/lib/server/zenitsu/history";
import { loadExecutionRecord, recordExecution, resolveExecutionMode } from "@/lib/server/zenitsu/execution";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Approved actions: what it takes to carry them out, and recording that they were.
 *
 * Kept separate from the decision route on purpose. Deciding is the owner saying yes;
 * carrying out is a different event that happens later, possibly by different means, and
 * conflating the two is exactly the confusion this stage exists to remove.
 */

type Params = { params: Promise<{ id: string }> };

/** GET /api/zenitsu/approvals/{id} — the request, its execution mode and its state. */
export async function GET(_request: NextRequest, { params }: Params) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That request id is not valid." }, 400);

  try {
    const record = await loadExecutionRecord(context.supabase, id);
    if (!record) return json({ error: "That request does not exist." }, 404);
    return json(record);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not load that request." }, 500);
  }
}

const executionSchema = z.object({
  result: z
    .string()
    .trim()
    .min(1, "Record what was done, in a line.")
    .max(2000, "Keep the record under 2000 characters."),
});

/**
 * POST — record that an approved action was carried out.
 *
 * This does not perform the action. Every action registered today is `manual`, meaning a
 * human does it outside the system and this records that they did. The response carries
 * the mode so a caller cannot present a human's assertion as the system's own work.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That request id is not valid." }, 400);

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = executionSchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? "That record was not valid." }, 400);
  }

  const outcome = await recordExecution(context.supabase, { id, result: parsed.data.result });
  if (!outcome.ok) {
    const status = outcome.kind === "not-found" ? 404 : outcome.kind === "denied" ? 403 : 409;
    return json({ error: outcome.reason, kind: outcome.kind }, status);
  }

  const mode = await resolveExecutionMode(context.supabase, outcome.record.action);
  return json({ record: outcome.record, execution_mode: mode.mode, description: mode.description });
}
