/**
 * Open-web research — deliberately separate from the supplier crawler.
 *
 * The crawler answers "what does this *marketplace* sell". Tavily answers "what does the
 * open *web* say about this product", which is a different question with a different
 * reliability profile. Keeping them apart means a web result is never mistaken for a
 * supplier listing, and the tool that reads the web says so in its name and its output.
 *
 * Two rules, both learned from how assistants embarass their owners:
 *
 * 1. **Popularity is not sales.** A web page saying a product is "popular" or "trending"
 *    is demand *evidence*, not a sales figure. Results are tagged `demandEvidence` so the
 *    model cannot restate an article's adjective as the shop's revenue.
 * 2. **Not configured is not "no results".** With no `TAVILY_API_KEY`, the call returns
 *    `configured: false` and an honest message. It never returns an empty list that reads
 *    as "the web knows nothing about this".
 */

const ENDPOINT = "https://api.tavily.com/search";

export type WebResult = {
  title: string;
  url: string;
  /** A snippet — treated as untrusted, sanitised by the caller before display. */
  content: string;
  score: number | null;
};

export type WebResearchResult =
  | {
      configured: true;
      query: string;
      answer: string | null;
      results: WebResult[];
      /**
       * Always true for this source. Present in the payload so the model is told, in the
       * data it reads, that these are web mentions and not the shop's own sales.
       */
      demandEvidence: true;
      note: string;
      read_at: string;
    }
  | { configured: false; query: string; message: string; read_at: string };

export type TavilyFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<unknown>;

async function defaultFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
): Promise<unknown> {
  // Tavily is a POST; `fetchPublicResource` is GET-oriented, so the request is made
  // directly here after asserting the destination is the expected public host. The
  // endpoint is a constant, so there is no SSRF surface: the URL is never user-supplied.
  const target = new URL(url);
  if (target.protocol !== "https:" || target.hostname !== "api.tavily.com") {
    throw new Error("Unexpected research endpoint.");
  }
  const response = await fetch(target, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Tavily responded ${response.status}: ${text.slice(0, 200)}`);
  }
  return response.json();
}

export function readTavilyKey(env: Record<string, string | undefined> = process.env): string | null {
  const key = env.TAVILY_API_KEY?.trim();
  return key ? key : null;
}

type TavilyPayload = {
  answer?: string;
  results?: { title?: string; url?: string; content?: string; score?: number }[];
};

export async function searchWeb(
  query: string,
  options: {
    maxResults?: number;
    now?: () => Date;
    fetcher?: TavilyFetch;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<WebResearchResult> {
  const now = options.now ?? (() => new Date());
  const readAt = now().toISOString();
  const key = readTavilyKey(options.env);
  if (!key) {
    return {
      configured: false,
      query,
      read_at: readAt,
      message:
        "Web research is not configured: TAVILY_API_KEY is not set in the server environment. Web results are unavailable until it is added.",
    };
  }

  const fetcher = options.fetcher ?? defaultFetch;
  const payload = (await fetcher(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      api_key: key,
      query,
      max_results: Math.min(10, Math.max(1, options.maxResults ?? 5)),
      include_answer: true,
      search_depth: "basic",
    }),
  })) as TavilyPayload;

  const results: WebResult[] = (payload.results ?? [])
    .filter((r): r is { title: string; url: string; content: string; score?: number } => Boolean(r?.url && r?.title))
    .map((r) => ({
      title: r.title,
      url: r.url,
      content: r.content ?? "",
      score: typeof r.score === "number" ? r.score : null,
    }));

  return {
    configured: true,
    query,
    answer: payload.answer ?? null,
    results,
    demandEvidence: true,
    note: "These are open-web mentions, used as demand *evidence* only. They are not sales figures and must never be reported as one.",
    read_at: readAt,
  };
}
