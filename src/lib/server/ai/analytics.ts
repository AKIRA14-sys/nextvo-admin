/**
 * Aggregation over rows that were actually logged — never over estimates.
 *
 * Pure functions only: the route reads `nextvo_ai_usage`, applies the owner's filters
 * in SQL, and hands the rows here. Every number in the analytics section is computed
 * from these rows; when the log is empty the summary is zeroes with empty groups,
 * which is the truth. `fallback_available` distinguishes "zero fallbacks happened"
 * from "the column does not exist yet because the observability migration has not
 * been applied" — unavailable is never presented as zero.
 */

export type UsageRow = {
  task: string;
  provider: string;
  model: string;
  ok: boolean;
  failure?: string | null;
  status?: number | null;
  latency_ms: number;
  created_at: string;
  fallback_used?: boolean | null;
  requested_model?: string | null;
};

export type UsageFilters = {
  from?: string;
  to?: string;
  provider?: string;
  model?: string;
  task?: string;
  outcome?: "ok" | "failed";
};

export type UsageSummary = {
  totals: {
    attempts: number;
    successes: number;
    failures: number;
    avg_latency_ms: number;
    fallbacks: number;
    fallback_available: boolean;
  };
  by_task: Array<{ task: string; attempts: number; successes: number; failures: number; avg_latency_ms: number }>;
  by_provider: Array<{ provider: string; attempts: number; failures: number; avg_latency_ms: number }>;
  by_model: Array<{
    provider: string;
    model: string;
    attempts: number;
    failures: number;
    avg_latency_ms: number;
    top_failure: string | null;
  }>;
  recent: Array<{
    at: string;
    task: string;
    provider: string;
    model: string;
    requested_model: string | null;
    outcome: "ok" | "failed";
    latency_ms: number;
    failure: string | null;
    fallback_used: boolean | null;
  }>;
};

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function topFailure(rows: readonly UsageRow[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.ok || !row.failure) continue;
    counts.set(row.failure, (counts.get(row.failure) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [failure, count] of counts) {
    if (count > bestCount) {
      best = failure;
      bestCount = count;
    }
  }
  return best;
}

export function summariseUsage(
  rows: readonly UsageRow[],
  options: { recentLimit?: number; fallbackAvailable?: boolean } = {},
): UsageSummary {
  const recentLimit = options.recentLimit ?? 50;
  const fallbackAvailable = options.fallbackAvailable ?? rows.length > 0;

  const successes = rows.filter((row) => row.ok).length;
  const failures = rows.length - successes;
  const fallbacks = fallbackAvailable ? rows.filter((row) => row.fallback_used === true).length : 0;

  const group = <K extends string>(key: (row: UsageRow) => K) => {
    const buckets = new Map<K, UsageRow[]>();
    for (const row of rows) {
      const bucketKey = key(row);
      const bucket = buckets.get(bucketKey);
      if (bucket) bucket.push(row);
      else buckets.set(bucketKey, [row]);
    }
    return buckets;
  };

  const byTask = [...group((row) => row.task)].map(([task, bucket]) => ({
    task,
    attempts: bucket.length,
    successes: bucket.filter((row) => row.ok).length,
    failures: bucket.filter((row) => !row.ok).length,
    avg_latency_ms: avg(bucket.map((row) => row.latency_ms)),
  }));

  const byProvider = [...group((row) => row.provider)].map(([provider, bucket]) => ({
    provider,
    attempts: bucket.length,
    failures: bucket.filter((row) => !row.ok).length,
    avg_latency_ms: avg(bucket.map((row) => row.latency_ms)),
  }));

  const byModel = [...group((row) => `${row.provider}::${row.model}`)].map(([, bucket]) => ({
    provider: bucket[0].provider,
    model: bucket[0].model,
    attempts: bucket.length,
    failures: bucket.filter((row) => !row.ok).length,
    avg_latency_ms: avg(bucket.map((row) => row.latency_ms)),
    top_failure: topFailure(bucket),
  }));

  const recent = [...rows]
    .sort((left, right) => (left.created_at < right.created_at ? 1 : left.created_at > right.created_at ? -1 : 0))
    .slice(0, recentLimit)
    .map((row) => ({
      at: row.created_at,
      task: row.task,
      provider: row.provider,
      model: row.model,
      requested_model: row.requested_model ?? null,
      outcome: (row.ok ? "ok" : "failed") as "ok" | "failed",
      latency_ms: row.latency_ms,
      failure: row.failure ?? null,
      fallback_used: row.fallback_used ?? null,
    }));

  return {
    totals: {
      attempts: rows.length,
      successes,
      failures,
      avg_latency_ms: avg(rows.map((row) => row.latency_ms)),
      fallbacks,
      fallback_available: fallbackAvailable,
    },
    by_task: byTask,
    by_provider: byProvider,
    by_model: byModel,
    recent,
  };
}
