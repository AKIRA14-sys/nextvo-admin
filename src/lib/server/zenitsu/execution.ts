import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Approval → execution.
 *
 * The rule this file exists to enforce: **approving is not doing**. An approval records
 * that the owner authorised something. Execution records that it happened, and the two
 * are separate events with separate timestamps and separate audit rows.
 *
 * Before this, the approval centre could only ever do the first half. `executed_at`
 * existed as a column, the UI rendered "Approved, but not yet carried out", and nothing
 * in the codebase could fill it — so an approved request stayed in that state forever,
 * and an owner reading the page could reasonably conclude the system had lost it.
 *
 * The three outcomes are deliberately distinct:
 *
 * - **automatic**: code performs the action. Only actions present in the registry with
 *   `execution_mode = 'automatic'` may ever be reported as executed by the system.
 * - **manual**: a human performs it outside the system, then records what they did. The
 *   system believes the human, and says so in the wording.
 * - **not executable**: no registry row, so the answer is "this cannot be carried out
 *   here" rather than a quiet success.
 */

export type ExecutionMode = "automatic" | "manual";

export type ExecutionRecord = {
  id: string;
  action: string;
  summary: string;
  status: string;
  execution_mode: ExecutionMode | "unregistered";
  description: string;
  executed_at: string | null;
  execution_result: string | null;
};

export type ExecutionOutcome =
  | { ok: true; record: ExecutionRecord }
  | { ok: false; reason: string; kind: "denied" | "not-found" | "not-approved" | "already-executed" | "unregistered" };

type Logger = { error: (message: string) => void };

const DEFAULT_LOGGER: Logger = { error: (message) => console.error(message) };

/**
 * How an approved action is meant to be carried out.
 *
 * Returns `unregistered` for an action the registry does not know. That is not a
 * fallback value: it means the approval cannot be executed by this system at all, and
 * every caller must treat it as a refusal rather than assume manual.
 */
export async function resolveExecutionMode(
  supabase: SupabaseClient,
  action: string,
  logger: Logger = DEFAULT_LOGGER,
): Promise<{ mode: ExecutionMode | "unregistered"; description: string }> {
  const { data, error } = await supabase
    .from("nextvo_zenitsu_action_registry")
    .select("execution_mode,description")
    .eq("action", action)
    .maybeSingle();

  if (error) {
    logger.error(`[zenitsu] Could not read the action registry: ${error.message}`);
    // A registry that cannot be read is a registry that cannot authorise anything.
    return { mode: "unregistered", description: "" };
  }
  if (!data) return { mode: "unregistered", description: "" };

  const row = data as { execution_mode?: string; description?: string };
  const mode = row.execution_mode === "automatic" ? "automatic" : "manual";
  return { mode, description: row.description ?? "" };
}

/** Reads one approval with its action, for display beside a decision. */
export async function loadExecutionRecord(supabase: SupabaseClient, id: string): Promise<ExecutionRecord | null> {
  const { data, error } = await supabase
    .from("nextvo_zenitsu_approvals")
    .select("id,action,summary,status,executed_at,execution_result")
    .eq("id", id)
    .maybeSingle();

  if (error || !data) return null;
  const row = data as {
    id: string;
    action: string;
    summary: string;
    status: string;
    executed_at: string | null;
    execution_result: string | null;
  };
  const { mode, description } = await resolveExecutionMode(supabase, row.action);
  return {
    id: row.id,
    action: row.action,
    summary: row.summary,
    status: row.status,
    execution_mode: mode,
    description,
    executed_at: row.executed_at,
    execution_result: row.execution_result,
  };
}

/**
 * Records that an approved action was carried out.
 *
 * The database function does the authorisation and the exactly-once check, because those
 * must not be racy: two browser tabs clicking "mark done" at the same moment must not
 * both succeed. This wrapper exists to turn the database's exceptions into a result the
 * UI can render without a try/catch at every call site.
 *
 * What it deliberately cannot do: it does not perform the action. Nothing here spends
 * money, sends a message or publishes a product. It records a human's assertion that
 * they did, which is a different and much smaller claim — and the UI is required to
 * word it that way.
 */
export async function recordExecution(
  supabase: SupabaseClient,
  options: { id: string; result: string; logger?: Logger },
): Promise<ExecutionOutcome> {
  const logger = options.logger ?? DEFAULT_LOGGER;
  const result = options.result.trim();

  if (!result) {
    return { ok: false, kind: "not-approved", reason: "Record what was done, in a line." };
  }

  const existing = await loadExecutionRecord(supabase, options.id);
  if (!existing) return { ok: false, kind: "not-found", reason: "That request no longer exists." };
  if (existing.execution_mode === "unregistered") {
    return {
      ok: false,
      kind: "unregistered",
      reason: `"${existing.action}" has no executor and no manual procedure registered, so it cannot be recorded as done.`,
    };
  }
  if (existing.status !== "approved") {
    return { ok: false, kind: "not-approved", reason: "Only an approved request can be carried out." };
  }
  if (existing.executed_at) {
    return { ok: false, kind: "already-executed", reason: "This request has already been carried out." };
  }

  const { data, error } = await supabase.rpc("nextvo_zenitsu_record_execution", {
    p_id: options.id,
    p_result: result,
  });

  if (error) {
    // The database has the last word: a race between two tabs surfaces here as the
    // function's own refusal, not as a successful second write.
    const message = error.message;
    logger.error(`[zenitsu] record_execution failed for ${options.id}: ${message}`);
    if (/already|not yet been carried out|only an approved/i.test(message)) {
      return { ok: false, kind: "already-executed", reason: "This request has already been carried out." };
    }
    return { ok: false, kind: "denied", reason: message };
  }

  const updated = Array.isArray(data) ? data[0] : data;
  if (!updated) return { ok: false, kind: "not-found", reason: "That request no longer exists." };

  const record = await loadExecutionRecord(supabase, options.id);
  return { ok: true, record: record ?? existing };
}

/**
 * The sentence the UI must use for a request that is approved but not carried out.
 *
 * Kept here rather than in the component so the wording stays with the rule it describes,
 * and so a test can assert the phrase that matters — that approval is not completion.
 */
export function describeExecutionState(record: ExecutionRecord): string {
  if (record.status === "rejected") return "Rejected. Nothing was carried out.";
  if (record.status === "expired") return "Expired before it was carried out. Nothing changed.";
  if (record.status !== "approved") return "Awaiting your decision. Nothing has been carried out.";
  if (record.executed_at) {
    return `Carried out ${record.executed_at.slice(0, 10)}. ${
      record.execution_mode === "manual"
        ? "Recorded by you, performed outside this system."
        : "Performed by the system."
    }`;
  }
  if (record.execution_mode === "unregistered") {
    return "Approved, but this action has no executor registered — it cannot be carried out here.";
  }
  if (record.execution_mode === "automatic") {
    return "Approved. The system has not carried this out yet.";
  }
  return "Approved, but not yet carried out. Perform it outside this system, then record it.";
}
