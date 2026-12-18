import { NextResponse, type NextRequest } from "next/server";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { summariseUsage, type UsageFilters, type UsageRow } from "@/lib/server/ai/analytics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/ai/usage — analytics over rows that were actually logged.
 *
 * Read-only: this route never writes. Filters (date range, provider, model, task,
 * outcome) run in SQL against `nextvo_ai_usage`; the aggregation is the pure
 * `summariseUsage`. When the observability columns from the migration file are not
 * present yet, the query retries with the base columns and reports
 * `fallback_available: false` — unavailable is never shown as zero. Aggregates are
 * computed over at most the most recent 2000 attempts in range, and the response says
 * so (`capped`) instead of implying the whole history was scanned.
 */

const MAX_ROWS = 2000;

export async function GET(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) {
    return NextResponse.json({ error: "Administrator access required." }, { status: 403 });
  }

  const params = request.nextUrl.searchParams;
  const filters: UsageFilters = {};
  const from = params.get("from");
  const to = params.get("to");
  const provider = params.get("provider");
  const model = params.get("model");
  const task = params.get("task");
  const outcome = params.get("outcome");
  if (from && /^\d{4}-\d{2}-\d{2}/.test(from)) filters.from = from;
  if (to && /^\d{4}-\d{2}-\d{2}/.test(to)) filters.to = to;
  if (provider && provider.length <= 40) filters.provider = provider;
  if (model && model.length <= 200) filters.model = model;
  if (task && task.length <= 40) filters.task = task;
  if (outcome === "ok" || outcome === "failed") filters.outcome = outcome;

  const ENRICHED = "task,provider,model,ok,failure,status,latency_ms,created_at,fallback_used,requested_model";
  const BASE = "task,provider,model,ok,failure,status,latency_ms,created_at";

  const runQuery = async (columns: string, withCount: boolean) => {
    let query = supabase
      .from("nextvo_ai_usage")
      .select(columns, withCount ? ({ count: "exact" } as { count: "exact" }) : undefined);
    if (filters.provider) query = query.eq("provider", filters.provider!);
    if (filters.model) query = query.eq("model", filters.model!);
    if (filters.task) query = query.eq("task", filters.task!);
    if (filters.outcome === "ok") query = query.eq("ok", true);
    if (filters.outcome === "failed") query = query.eq("ok", false);
    if (filters.from) query = query.gte("created_at", filters.from!);
    if (filters.to) query = query.lte("created_at", filters.to!);
    return query.order("created_at", { ascending: false }).limit(MAX_ROWS);
  };

  let response = await runQuery(ENRICHED, true);
  let fallbackAvailable = true;
  if (response.error) {
    // Missing observability columns (migration not applied yet) look like a schema
    // error: fall back to the base columns and say so. Any other failure is a real
    // failure — surfaced, never papered over with an empty dashboard.
    const missingColumn = /column|schema|does not exist|fallback_used|requested_model/i.test(
      response.error.message ?? "",
    );
    if (!missingColumn) {
      return NextResponse.json({ error: response.error.message }, { status: 500 });
    }
    response = await runQuery(BASE, true);
    fallbackAvailable = false;
    if (response.error) {
      return NextResponse.json({ error: response.error.message }, { status: 500 });
    }
  }

  const rows = (response.data ?? []) as unknown as UsageRow[];
  const exactTotal = response.count ?? rows.length;
  const summary = summariseUsage(rows, { fallbackAvailable, recentLimit: 50 });

  return NextResponse.json({
    summary,
    exact_total: exactTotal,
    capped: exactTotal > rows.length,
    scanned: rows.length,
    max_rows: MAX_ROWS,
    fallback_available: fallbackAvailable,
    filters_applied: filters,
    note: "Every number is computed from logged nextvo_ai_usage rows. Token counts are not captured because the current provider responses are not parsed for usage — that metric is unavailable, not zero.",
  });
}
