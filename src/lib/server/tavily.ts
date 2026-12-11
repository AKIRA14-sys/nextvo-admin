/**
 * Tavily web search — the external research arm.
 *
 * Kept strictly apart from the supplier crawler: this searches the wider web and returns
 * *evidence*, not supplier listings. Every result is typed by what it actually proves, so
 * a search trend can never be presented downstream as a verified sale.
 *
 * The key is read from `TAVILY_API_KEY` on the server only. Nothing here runs in a
 * browser, and no code path puts the key into a response body.
 */

const TAVILY_ENDPOINT = "https://api.tavily.com/search";

/** Bounded, because a research turn must not become an unbounded crawl of the web. */
export const MAX_RESULTS = 8;

export type TavilySearchParams = {
  query: string;
  /** Hint at the kind of research; influences the query, not the provider. */
  intent?: "general" | "product_discovery" | "price_research" | "demand_research" | "trend_research";
  maxResults?: number;
};

export type TavilyResult = {
  title: string;
  url: string;
  snippet: string;
};

export type TavilySearchSuccess = {
  ok: true;
  query: string;
  intent: string;
  results: TavilyResult[];
  searchedAt: string;
  latencyMs: number;
};

export type TavilySearchFailure = {
  ok: false;
  message: string;
  latencyMs: number;
};

export type TavilySearchOutcome = TavilySearchSuccess | TavilySearchFailure;

/**
 * What a snippet may claim, classified conservatively.
 *
 * The classifier looks only at the *language of the snippet*. It will never upgrade a
 * claim: without an explicit verified-sales signal, evidence stays an indicator.
 */
export type EvidenceType = "verified_sales" | "popularity_indicator" | "search_trend" | "estimate" | "claim";

export function classifyEvidence(text: string): EvidenceType {
  const lower = text.toLowerCase();
  if (/\b(verified sales|sales data|units sold|order data)\b/.test(lower)) return "verified_sales";
  if (/\b(trend|trending|rising interest|search volume|google trends)\b/.test(lower)) return "search_trend";
  if (/\b(best.?sell\w*|popular|top.?rated|most bought|in demand|demand)\b/.test(lower)) {
    return "popularity_indicator";
  }
  if (/\b(estimated|approximately|around|roughly|~)\b/.test(lower)) return "estimate";
  return "claim";
}

function intentQuerySuffix(intent: TavilySearchParams["intent"]): string {
  switch (intent) {
    case "product_discovery":
      return " top selling products";
    case "price_research":
      return " price range";
    case "demand_research":
      return " market demand popularity";
    case "trend_research":
      return " trends this year";
    default:
      return "";
  }
}

export function readTavilyConfig(env: Record<string, string | undefined> = process.env): string | null {
  return env.TAVILY_API_KEY?.trim() || null;
}

export async function searchTavily(
  params: TavilySearchParams,
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    now?: () => Date;
  } = {},
): Promise<TavilySearchOutcome> {
  const startedAt = Date.now();
  const apiKey = readTavilyConfig(options.env);
  if (!apiKey) {
    return { ok: false, message: "TAVILY_API_KEY is not set, so web research is unavailable.", latencyMs: 0 };
  }

  const query = `${params.query.trim()}${intentQuerySuffix(params.intent)}`.slice(0, 400);
  const maxResults = Math.min(Math.max(params.maxResults ?? MAX_RESULTS, 1), MAX_RESULTS);
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const response = await fetchImpl(TAVILY_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        max_results: maxResults,
        search_depth: "basic",
        include_answer: false,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });

    if (!response.ok) {
      return {
        ok: false,
        message: `Tavily returned ${response.status}. Web research is temporarily unavailable.`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const body = (await response.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    const now = options.now ?? (() => new Date());
    const results = (body.results ?? [])
      .filter((entry): entry is { title: string; url: string; content: string } =>
        Boolean(entry.url && typeof entry.url === "string"),
      )
      .slice(0, maxResults)
      .map((entry) => ({
        title: (entry.title ?? "").slice(0, 300),
        url: entry.url.slice(0, 2000),
        snippet: (entry.content ?? "").slice(0, 1000),
      }));

    return {
      ok: true,
      query,
      intent: params.intent ?? "general",
      results,
      searchedAt: now().toISOString(),
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.name === "TimeoutError"
          ? "Tavily timed out. Try again in a moment."
          : "Tavily search failed. Web research is temporarily unavailable.",
      latencyMs: Date.now() - startedAt,
    };
  }
}
