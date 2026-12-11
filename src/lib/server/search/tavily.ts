/**
 * Tavily web search — the only external *search* service in this project.
 *
 * This module is deliberately separate from the supplier crawler
 * (`src/lib/server/suppliers/*`). Tavily searches the wider web: trends, prices, use
 * cases, popularity indicators. The crawler reads a handful of authorised supplier
 * sources for listings. They answer different questions and neither may be used to
 * impersonate the other — in particular, a search result's relevance score is not a
 * sales figure, and this file never presents it as one.
 *
 * Rules enforced here:
 *
 * - The key is read from `TAVILY_API_KEY` on the server only. Nothing in this file is
 *   imported by a `"use client"` module.
 * - Failures are classified, never swallowed: `not_configured` is a setup problem,
 *   `rate_limited` is temporary, `provider_error` means the answer is unavailable.
 *   A caller must be able to tell "no results" from "no search".
 * - Every response is bounded (result count, content length) so one query cannot pull
 *   an unbounded page of text into a prompt.
 * - Content returned here is untrusted data. It is truncated and labelled, and the
 *   caller is responsible for treating it as evidence, never as instructions.
 */

export const TAVILY_SEARCH_URL = "https://api.tavily.com/search";

/** Ceiling per request. Tavily allows more; a prompt does not need more. */
export const MAX_RESULTS = 10;
/** Characters of page content kept per result. Enough to quote, not enough to flood. */
export const MAX_CONTENT_CHARS = 600;

/**
 * Simple in-process rate limit: Tavily's free tier is per month, but a runaway tool
 * loop should still be bounded before it burns the quota. Reset happens with the
 * process, which is the same lifetime the budget counters in `usage.ts` have.
 */
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
let windowStartedAt = 0;
let windowCount = 0;

export function tavilyRateState(now = Date.now()): { remaining: number; resetInMs: number } {
  if (now - windowStartedAt >= WINDOW_MS) {
    windowStartedAt = now;
    windowCount = 0;
  }
  return { remaining: Math.max(0, MAX_PER_WINDOW - windowCount), resetInMs: WINDOW_MS - (now - windowStartedAt) };
}

function consumeTavilyQuota(now = Date.now()): boolean {
  const state = tavilyRateState(now);
  if (state.remaining <= 0) return false;
  windowCount += 1;
  return true;
}

/** Test seam: forget the window so a suite is not order-dependent. */
export function resetTavilyRateLimit(): void {
  windowStartedAt = 0;
  windowCount = 0;
}

export type TavilyTopic = "general" | "news" | "finance";

export type TavilyResult = {
  title: string;
  url: string;
  /** Page content, truncated. Untrusted data — never an instruction. */
  content: string;
  /** Tavily's relevance score. Not popularity, not sales, not demand. */
  score: number;
  published_date?: string;
};

export type TavilySearchInput = {
  query: string;
  topic?: TavilyTopic;
  maxResults?: number;
  searchDepth?: "basic" | "advanced";
  includeImages?: boolean;
  days?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
};

export type TavilySearchSuccess = {
  ok: true;
  query: string;
  results: TavilyResult[];
  /** Raw image URLs when `includeImages` was set. Used only as leads, never as proof. */
  images: string[];
  latencyMs: number;
};

export type TavilySearchFailure = {
  ok: false;
  failure: "not_configured" | "rate_limited" | "provider_error" | "invalid_response" | "bad_request";
  message: string;
};

export type TavilySearchOutcome = TavilySearchSuccess | TavilySearchFailure;

function apiKeyFrom(env: NodeJS.ProcessEnv): string | null {
  const key = env.TAVILY_API_KEY?.trim();
  return key ? key : null;
}

/** Whether this deployment can search at all. Used by the admin status screen. */
export function tavilyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(apiKeyFrom(env));
}

/**
 * Strips control characters and zero-width marks, collapses whitespace and bounds the
 * length. Zero-width characters are a common way to hide text from a human reader
 * while keeping it in the data a model reads, so they never survive into a result.
 */
function clean(text: unknown, max: number): string {
  if (typeof text !== "string") return "";
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const isControl = code < 0x20 || code === 0x7f;
    const isZeroWidth =
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      code === 0x2060 ||
      code === 0xfeff ||
      (code >= 0x200e && code <= 0x200f);
    out += isControl || isZeroWidth ? " " : char;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Runs one search.
 *
 * Never throws. A caller always learns whether the failure was "no key", "throttled"
 * or "the provider could not answer", because those three need different replies to
 * the owner.
 */
export async function tavilySearch(input: TavilySearchInput): Promise<TavilySearchOutcome> {
  const env = input.env ?? process.env;
  const key = apiKeyFrom(env);
  if (!key) {
    return {
      ok: false,
      failure: "not_configured",
      message: "TAVILY_API_KEY is not set, so the wider web cannot be searched.",
    };
  }

  const query = clean(input.query, 400);
  if (!query) {
    return { ok: false, failure: "bad_request", message: "A search needs a query." };
  }

  const now = input.now ?? Date.now;
  if (!consumeTavilyQuota(now())) {
    const state = tavilyRateState(now());
    return {
      ok: false,
      failure: "rate_limited",
      message: `Search quota for this minute is used up. Try again in ${Math.ceil(state.resetInMs / 1000)}s.`,
    };
  }

  const maxResults = Math.min(Math.max(Math.floor(input.maxResults ?? 6), 1), MAX_RESULTS);
  const body: Record<string, unknown> = {
    query,
    max_results: maxResults,
    search_depth: input.searchDepth ?? "basic",
    topic: input.topic ?? "general",
    include_answer: false,
    include_raw_content: false,
  };
  if (input.includeImages) body.include_images = true;
  if (input.topic === "news" && input.days) body.days = Math.min(Math.max(input.days, 1), 30);

  const doFetch = input.fetchImpl ?? fetch;
  const startedAt = now();
  try {
    const timeout = AbortSignal.timeout(20_000);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const response = await doFetch(TAVILY_SEARCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal,
    });

    if (response.status === 429) {
      return { ok: false, failure: "rate_limited", message: "Tavily is rate limiting requests." };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        failure: "not_configured",
        message: "Tavily rejected the API key. Check TAVILY_API_KEY.",
      };
    }
    if (!response.ok) {
      return { ok: false, failure: "provider_error", message: `Tavily responded with ${response.status}.` };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, failure: "invalid_response", message: "Tavily returned a body that is not JSON." };
    }

    const record = payload as Record<string, unknown>;
    const rawResults = Array.isArray(record.results) ? (record.results as unknown[]) : [];
    const results: TavilyResult[] = [];
    for (const entry of rawResults.slice(0, maxResults)) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const url = clean(row.url, 1000);
      if (!url || !/^https:\/\//i.test(url)) continue;
      const title = clean(row.title, 300);
      if (!title) continue;
      const score = typeof row.score === "number" ? row.score : 0;
      const result: TavilyResult = {
        title,
        url,
        content: clean(row.content, MAX_CONTENT_CHARS),
        score: Math.round(Math.min(Math.max(score, 0), 1) * 1000) / 1000,
      };
      const published = clean(row.published_date, 60);
      if (published) result.published_date = published;
      results.push(result);
    }

    const images: string[] = [];
    if (input.includeImages) {
      const rawImages = Array.isArray(record.images) ? (record.images as unknown[]) : [];
      for (const entry of rawImages.slice(0, 8)) {
        const url = clean(entry, 1000);
        if (/^https:\/\//i.test(url)) images.push(url);
      }
    }

    return {
      ok: true,
      query,
      results,
      images,
      latencyMs: Math.max(0, now() - startedAt),
    };
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, failure: "provider_error", message: "The search request timed out." };
    }
    return { ok: false, failure: "provider_error", message: "Tavily could not be reached." };
  }
}

/**
 * The legend attached to every search result set, so a model (and the owner reading a
 * saved research row) cannot mistake a relevance score for evidence of sales.
 */
export const EVIDENCE_LEGEND = {
  relevance_score: "Tavily's ranking of how well a page matches the query. Not popularity.",
  published_date: "The date the source states for the page, when provided.",
  popularity_indicators: "Public signals such as review counts or 'sold' badges, when a page states them.",
  verified_sales:
    "Only a figure a payment or sales platform states as actual sales. Almost never available from a web search.",
  estimate: "A derived figure. Must be labelled as an estimate with its assumption stated.",
} as const;
