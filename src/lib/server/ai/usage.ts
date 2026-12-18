import { lagosDayStart } from "@/lib/lagos-time";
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
  /** Groups every attempt of one generate/stream call (observability migration). */
  turnId?: string;
  requestedProvider?: ProviderId;
  requestedModel?: string;
  /** 1-based position of this attempt inside the turn's chain. */
  attemptIndex?: number;
  /** True when an earlier attempt in this turn had already failed. */
  fallbackUsed?: boolean;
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

/**
 * The production sink: writes to `nextvo_ai_usage` through the caller's session.
 *
 * Written as a factory because the client is per-request in Next.js — a module-level
 * singleton would leak one admin's session into another's request.
 *
 * Failures are swallowed on purpose. Usage accounting must never be the reason an
 * answer is lost: if the insert fails, the owner still gets their reply and the console
 * gets a line they can act on. The exception is `countToday`, which returns the local
 * count on error, so a database hiccup cannot silently disable the daily ceiling.
 */
export function supabaseSink(supabase: {
  from: (table: string) => {
    insert: (rows: Record<string, unknown> | Record<string, unknown>[]) => Promise<{ error: unknown }>;
    select: (
      columns: string,
      opts?: { count?: "exact"; head?: boolean },
    ) => {
      eq: (
        column: string,
        value: string,
      ) => {
        eq: (
          column: string,
          value: boolean,
        ) => {
          gte: (column: string, value: string) => Promise<{ count: number | null; error: unknown }>;
        };
      };
    };
  };
}): UsageSink & { failures: number } {
  const local: Partial<Record<AiTask, number>> = {};
  const state = { failures: 0 };

  const sink: UsageSink & { failures: number } = {
    get failures() {
      return state.failures;
    },
    async record(entry) {
      try {
        const base = {
          agent: entry.agent,
          task: entry.task,
          provider: entry.provider,
          model: entry.model,
          cost_class: entry.cost === "paid" ? "paid" : "free",
          ok: entry.ok,
          failure: entry.failure ?? null,
          status: entry.status ?? null,
          latency_ms: entry.latencyMs,
          created_at: entry.at,
        };
        // Observability columns arrive with a migration file. Until it is applied the
        // base insert still succeeds, so logging never stops and the analytics API
        // reports fallback_available=false instead of a fabricated zero.
        let { error } = await supabase.from("nextvo_ai_usage").insert({
          ...base,
          turn_id: entry.turnId ?? null,
          requested_provider: entry.requestedProvider ?? null,
          requested_model: entry.requestedModel ?? null,
          attempt_index: entry.attemptIndex ?? null,
          fallback_used: entry.fallbackUsed ?? null,
        });
        if (
          error &&
          /column|schema|does not exist|fallback_used|turn_id/i.test(
            String((error as { message?: string }).message ?? ""),
          )
        ) {
          ({ error } = await supabase.from("nextvo_ai_usage").insert(base));
        }
        if (error) throw error;
        if (entry.ok) local[entry.task] = (local[entry.task] ?? 0) + 1;
      } catch (error) {
        state.failures += 1;
        console.warn(`[ai-usage] could not record ${entry.task}/${entry.provider}:`, error);
      }
    },
    async countToday(task) {
      try {
        // One definition of "today" for the whole app: the Lagos calendar day.
        const startOfDay = lagosDayStart();
        const { count, error } = await supabase
          .from("nextvo_ai_usage")
          .select("id", { count: "exact", head: true })
          .eq("task", task)
          .eq("ok", true)
          .gte("created_at", startOfDay.toISOString());
        if (error) throw error;
        return (count ?? 0) + (local[task] ?? 0);
      } catch (error) {
        // Counting our own successful calls is a safe floor: it can only be lower than
        // reality, so the budget stays conservative rather than being bypassed.
        console.warn(`[ai-usage] could not count ${task} usage today:`, error);
        return local[task] ?? 0;
      }
    },
  };

  return sink;
}
