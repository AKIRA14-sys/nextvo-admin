import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";

/**
 * GET /api/mobile/approvals — the approval queue for the phone.
 *
 * Approvals are shared across admin accounts (the existing policy is `nextvo_is_admin()`),
 * so this returns the same queue the web page shows, read through the caller's own
 * bearer session. The decision itself lives in `/api/mobile/approvals/[id]`.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ApprovalRow = {
  id: string;
  action: string;
  summary: string;
  reason: string;
  estimated_cost_ngn: number | string | null;
  status: string;
  requested_at: string;
  decided_at: string | null;
  decision_note: string | null;
  executed_at: string | null;
};

const STATUSES = new Set(["pending", "approved", "rejected", "expired"]);

function approvalView(row: ApprovalRow) {
  const cost =
    row.estimated_cost_ngn === null || row.estimated_cost_ngn === undefined ? null : Number(row.estimated_cost_ngn);
  return {
    id: row.id,
    action: row.action,
    summary: row.summary,
    reason: row.reason,
    estimated_cost_ngn: cost !== null && Number.isFinite(cost) ? cost : null,
    status: row.status,
    requested_at: row.requested_at,
    decided_at: row.decided_at,
    decision_note: row.decision_note,
    executed_at: row.executed_at,
  };
}

export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const statusParam = new URL(request.url).searchParams.get("status") ?? "pending";
  const status = STATUSES.has(statusParam) ? statusParam : "pending";

  const { data, error } = await context.supabase
    .from("nextvo_zenitsu_approvals")
    .select("id,action,summary,reason,estimated_cost_ngn,status,requested_at,decided_at,decision_note,executed_at")
    .eq("status", status)
    .order("requested_at", { ascending: false })
    .limit(100);

  if (error) {
    const missing = error.code === "42P01" || /does not exist/i.test(error.message);
    return json(
      {
        error: missing
          ? "The approval queue is not set up. Apply supabase/migrations/20261206140000_nextvo_zenitsu_agent.sql."
          : "The approval queue could not be loaded.",
      },
      500,
    );
  }

  const approvals = ((data ?? []) as ApprovalRow[]).map(approvalView);

  // Which actions have code behind them. Best-effort: a missing registry leaves every
  // card as "not registered" rather than failing the whole screen.
  let registry: Record<string, { execution_mode: string; description: string }> = {};
  try {
    const reg = await context.supabase
      .from("nextvo_zenitsu_action_registry")
      .select("action,execution_mode,description");
    if (!reg.error && Array.isArray(reg.data)) {
      registry = {};
      for (const entry of reg.data as Array<{ action: string; execution_mode: string; description: string }>) {
        registry[entry.action] = { execution_mode: entry.execution_mode, description: entry.description };
      }
    }
  } catch {
    // Optional enrichment only.
  }

  return json({ approvals, status, registry });
}
