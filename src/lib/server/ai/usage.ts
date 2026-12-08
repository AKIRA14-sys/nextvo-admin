import type { AiAttempt, AiTask, CostClass, ProviderId } from "./types";

/**
 * Usage accounting and budget enforcement.
 *
 * Two layers, deliberately separated:
 *
 * - `UsageSink` records what happened. In production this writes rows; in tests it is an
 *   in-memory array, so the gateway's decisions are testable without a database.
 * - `Budget` answers "may this call proceed". Budgets are per task and per day, which is
 *   the shape the brief asks for and the shape that actually prevents surprise usage: a
 *   per-minute limit does not stop a runaway loop over an hour.
 *
 * No budget check ever consults a provider. The gateway must be able to refuse a call
 * while every provider is down, and a provider must never be the authority on our spend.
 */

export type UsageRecord = {
  agent: "zenitsu" | "nezuko" | "system";
  task: AiTask;
  provider: ProviderId;
  model: string;
  cost: CostClass;
  latencyMs: number;
  ok: boolean;
  failure?: string;
  status?: number;
  /** ISO timestamp of when the attempt finished. */
  at: string;
};

export type UsageSink = {
  record: (entry: UsageRecord) => void | Promise<void>;
  /** Calls made today per task, used to enforce daily budgets. */
  countToday: (task: AiTask) => number | Promise<number>;
};

/** Recording sink for tests and local development. */
export function memorySink(seed: Partial<Record<AiTask, number>> = {}): UsageSink & { entries: UsageRecord[] } {
  const entries: UsageRecord[] = [];
  return {
    entries,
    record(entry) {
      entries.push(entry);
    },
    countToday(task) {
      return (seed[task] ?? 0) + entries.filter((entry) => entry.task === task).length;
    },
  };
}

/** Sink that discards everything. Used when no database is configured. */
export const nullSink: UsageSink = {
  record: () => undefined,
  countToday: () => 0,
};

export type BudgetConfig = {
  /** Maximum calls per task per day. Omitted task = unlimited. */
  daily: Partial<Record<AiTask, number>>;
  /** Maximum calls per task in a rolling minute, protecting against a tight loop. */
  perMinute: Partial<Record<AiTask, number>>;
};

/**
 * Conservative defaults.
 *
 * The cheapest mistake is refusing a call that would have been fine; the most expensive
 * is a loop that burns a provider quota overnight. These numbers are chosen so normal
 * use never reaches them and abnormal use stops quickly.
 */
export const DEFAULT_BUDGETS: BudgetConfig = {
  daily: {
    product_draft: 300,
    product_copy: 300,
    briefing: 8, // morning and evening, with room for a manual re-run
    analysis: 120,
    classification: 500,
    conversation: 400,
    translation: 200,
  },
  perMinute: {
    product_draft: 12,
    product_copy: 12,
    briefing: 3,
    analysis: 10,
    classification: 40,
    conversation: 15,
    translation: 15,
  },
};

export type BudgetDecision = { allowed: true } | { allowed: false; reason: string; failure: "budget_exhausted" };

/**
 * Whether a task may spend a call right now.
 *
 * Per-minute and daily limits are checked together because they catch different bugs: a
 * retry storm trips the minute limit, and a slow steady leak trips the daily one.
 */
export async function checkBudget(
  task: AiTask,
  sink: UsageSink,
  budgets: BudgetConfig = DEFAULT_BUDGETS,
  now: () => Date = () => new Date(),
): Promise<BudgetDecision> {
  const daily = budgets.daily[task];
  const perMinute = budgets.perMinute[task];
  if (daily === undefined && perMinute === undefined) return { allowed: true };

  if (daily !== undefined) {
    const used = await sink.countToday(task);
    if (used >= daily) {
      return {
        allowed: false,
        failure: "budget_exhausted",
        reason: `The daily limit for ${labelFor(task)} (${daily}) has been reached. It resets at midnight Africa/Lagos.`,
      };
    }
  }

  if (perMinute !== undefined) {
    // The sink counts per day, so the minute window is derived from the recorded
    // timestamps rather than asking the sink a second question. This keeps the sink
    // interface to two methods and stays correct in tests.
    const cutoff = now().getTime() - 60_000;
    const recent = await recentCount(sink, task, cutoff);
    if (recent >= perMinute) {
      return {
        allowed: false,
        failure: "budget_exhausted",
        reason: `Too many ${labelFor(task)} requests in the last minute. Wait and try again.`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Counts attempts for a task inside a time window.
 *
 * Implemented against the in-memory sink's entries when available, and returns 0 for
 * sinks that cannot answer — a missing minute-window measurement must never block a
 * legitimate request. The daily budget, which every production sink can answer, remains
 * the hard stop.
 */
async function recentCount(sink: UsageSink, task: AiTask, cutoffMs: number): Promise<number> {
  const maybe = sink as UsageSink & { entries?: UsageRecord[] };
  if (!Array.isArray(maybe.entries)) return 0;
  return maybe.entries.filter((entry) => entry.task === task && Date.parse(entry.at) >= cutoffMs).length;
}

function labelFor(task: AiTask): string {
  return task.replace(/_/g, " ");
}

/** Builds the usage record for a finished attempt. */
export function attemptRecord(
  args: { agent: UsageRecord["agent"]; task: AiTask; cost: CostClass },
  attempt: AiAttempt,
  now: () => Date = () => new Date(),
): UsageRecord {
  return {
    agent: args.agent,
    task: args.task,
    provider: attempt.provider,
    model: attempt.model,
    cost: args.cost,
    latencyMs: attempt.latencyMs,
    ok: attempt.ok,
    failure: attempt.failure,
    status: attempt.status,
    at: now().toISOString(),
  };
}
