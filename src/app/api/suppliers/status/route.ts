import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { ADAPTERS } from "@/lib/server/suppliers/service";
import { tavilyConfigured } from "@/lib/server/search/tavily";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/suppliers/status — crawler activity, source readiness and search config.
 *
 * This is the screen that answers "is anything actually wired up". It reports the real
 * state of every external dependency: adapter readiness with the reason, Tavily's
 * configuration (never the key), and the last runs with their counts and errors.
 */
export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const [runs, sources] = await Promise.all([
    context.supabase
      .from("nextvo_crawler_runs")
      .select(
        "id,source,query,search_request,status,records_discovered,records_new,records_updated,error,started_at,completed_at,duration_ms",
      )
      .order("started_at", { ascending: false })
      .limit(30),
    context.supabase
      .from("nextvo_supplier_sources")
      .select("key,label,kind,base_url,access_mode,enabled,config,last_status,last_checked_at,updated_at"),
  ]);

  if (runs.error) return json({ error: runs.error.message }, 500);

  const readiness = Object.fromEntries(
    Object.values(ADAPTERS).map((adapter) => {
      const status = adapter.status({ env: process.env });
      return [adapter.key, { ready: status.ready, reason: status.reason, access_mode: adapter.accessMode }];
    }),
  );

  return json({
    runs: runs.data ?? [],
    sources: sources.error ? [] : (sources.data ?? []),
    sources_error: sources.error?.message,
    readiness,
    tavily: {
      configured: tavilyConfigured(process.env),
      note: tavilyConfigured(process.env)
        ? "TAVILY_API_KEY is present on the server. Web search is available."
        : "TAVILY_API_KEY is not set. Add it to the server environment (never NEXT_PUBLIC_) to enable web search.",
    },
    limits: { runs_per_source_per_hour: 10, discovery_limit_per_run: 40 },
  });
}
