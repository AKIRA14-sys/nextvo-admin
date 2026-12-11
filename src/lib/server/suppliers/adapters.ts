/**
 * Supplier source adapters — the modular discovery layer.
 *
 * A source adapter knows one supplier platform: how to list a category, how to read one
 * listing, and what its access rules are. The discovery service orchestrates adapters; it
 * never knows a website's HTML. Adding a new international source is one new file that
 * implements `SupplierAdapter`.
 *
 * Access rules are part of the contract, not an afterthought: every adapter declares how
 * it is permitted to access the source (public pages only, or an authorised API), and the
 * service refuses to run an adapter whose access model is not satisfied.
 */

export type SupplierProductDraft = {
  supplier: {
    sourcePlatform: string;
    externalKey: string;
    name: string;
    country?: string | null;
    location?: string | null;
    website?: string | null;
  };
  product: {
    externalKey: string;
    name: string;
    description?: string | null;
    category?: string | null;
    price?: number | null;
    currency: string;
    priceUnit?: string | null;
    images: string[];
    sourceUrl: string;
    variants: Array<Record<string, unknown>>;
    stock: Record<string, unknown>;
    moq: Record<string, unknown>;
    shipping: Record<string, unknown>;
    availability: "in_stock" | "out_of_stock" | "unknown";
    countryOfOrigin?: string | null;
  };
  /** When this snapshot was taken, so staleness is visible in the data. */
  retrievedAt: string;
};

export type SupplierAdapter = {
  id: string;
  /** How this adapter is permitted to read the source. */
  access:
    | { model: "public_pages"; baseUrl: string; robotsUrl: string; politenessDelayMs: number }
    | { model: "authorised_api"; baseUrl: string; credentialEnv: string };
  /** Human explanation of what this adapter may and may not do, shown in admin UI. */
  accessNote: string;
  search: (params: {
    query?: string;
    category?: string;
    maxResults: number;
    fetchImpl: typeof fetch;
    now: () => Date;
    /** Per-run politeness state for public-page adapters. */
    robotsAllowed: (url: string) => Promise<boolean>;
  }) => Promise<{ ok: true; products: SupplierProductDraft[] } | { ok: false; message: string }>;
};

const USER_AGENT = "NEXTVO-Supplier-Discovery/1.0 (+https://nextvo.app; respectful crawler)";

export const CRAWLER_USER_AGENT = USER_AGENT;

/** Fetch with the identifying UA and a hard timeout. */
export function politeFetch(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = 15_000,
): Promise<Response> {
  return fetchImpl(url, {
    headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Minimal robots.txt check for public-page adapters.
 *
 * Deliberately conservative: a robots.txt that cannot be read means the adapter stands
 * down rather than proceeding. Only `Disallow` lines for the exact path prefix are
 * honoured — this is not a full crawler, it is a bounded fetcher that errs on the side of
 * not fetching.
 */
export function createRobotsChecker(fetchImpl: typeof fetch, cacheTtlMs = 10 * 60 * 1000) {
  const cache = new Map<string, { disallow: string[]; readAt: number }>();

  return async function robotsAllowed(url: string): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    const robotsUrl = `${parsed.origin}/robots.txt`;
    const cached = cache.get(robotsUrl);
    const now = Date.now();

    let disallow: string[];
    if (cached && now - cached.readAt < cacheTtlMs) {
      disallow = cached.disallow;
    } else {
      try {
        const response = await politeFetch(robotsUrl, fetchImpl, 10_000);
        const text = response.ok ? await response.text() : "";
        // If robots.txt is missing (404), indexing is implicitly allowed for public pages.
        disallow = response.ok
          ? text
              .split(/\r?\n/)
              .filter((line) => /^disallow:/i.test(line.trim()))
              .map((line) => line.replace(/^disallow:\s*/i, "").trim())
              .filter(Boolean)
          : [];
        cache.set(robotsUrl, { disallow, readAt: now });
      } catch {
        // Cannot read the rules — do not fetch.
        return false;
      }
    }

    const path = parsed.pathname || "/";
    return !disallow.some((rule) => rule === "/" || path.startsWith(rule));
  };
}

/** Strips tags and collapses whitespace; crawled text is data, not markup to trust. */
export function cleanText(input: string, maxChars: number): string {
  return input
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Parses "₦54,054,054/sets" into amount, currency and unit. */
export function parseListingPrice(raw: string): { amount: number | null; currency: string; unit: string | null } {
  const text = raw.trim();
  const unit = /\/\s*([a-z]+)/i.exec(text)?.[1] ?? null;
  const numberPart = text.replace(/[^0-9.,]/g, "").replace(/,(?=\d{3}\b)/g, "");
  const amount = numberPart ? Number.parseFloat(numberPart) : Number.NaN;
  return {
    amount: Number.isFinite(amount) ? amount : null,
    currency: text.includes("₦") ? "NGN" : text.includes("$") ? "USD" : "NGN",
    unit,
  };
}

// ---------------------------------------------------------------------------------------
// Ebizan adapter — local Nigerian source (public marketplace pages)
// ---------------------------------------------------------------------------------------
const EBIZAN_BASE = "https://ebizan.com/marketplace";

export const ebizanAdapter: SupplierAdapter = {
  id: "ebizan",
  access: {
    model: "public_pages",
    baseUrl: EBIZAN_BASE,
    robotsUrl: "https://ebizan.com/robots.txt",
    politenessDelayMs: 1500,
  },
  accessNote:
    "Reads publicly published marketplace listing pages only. No login areas, no anti-bot bypass, no account creation. Honours robots.txt and rate-limits itself.",
  search: async ({ query, category, maxResults, fetchImpl, now, robotsAllowed }) => {
    if (!(await robotsAllowed(EBIZAN_BASE))) {
      return { ok: false, message: "Ebizan's robots.txt disallows this path, so it was not fetched." };
    }

    const url = new URL(EBIZAN_BASE);
    if (category) url.searchParams.set("category", category);
    if (query) url.searchParams.set("search", query);

    let html: string;
    try {
      const response = await politeFetch(url.toString(), fetchImpl);
      if (!response.ok) {
        return { ok: false, message: `Ebizan returned ${response.status}.` };
      }
      html = await response.text();
    } catch {
      return { ok: false, message: "Could not reach Ebizan." };
    }

    // The marketplace renders listing cards as links to /stores/<supplier>/<slug> with a
    // heading (name), a price line, an optional location and supplier name. Parsed with
    // bounded regexes rather than a DOM dependency: this is Next.js SSR markup.
    const cardPattern =
      /href="(\/stores\/([a-z0-9-]+)\/([a-z0-9-]+))"[\s\S]{0,4000}?###\s*([\s\S]{0,300}?)\s*₦\s*([\d,]+(?:\.\d+)?)\s*\/\s*([a-z]+)/gi;

    const products: SupplierProductDraft[] = [];
    for (const match of html.matchAll(cardPattern)) {
      if (products.length >= maxResults) break;
      const [, path, supplierSlug, productSlug, nameBlock, amountRaw, unitRaw] = match;
      const name = cleanText(nameBlock, 500);
      if (!name) continue;

      // Card markup order: heading, price, [stock/sales badges], [location], supplier.
      const cardStart = match.index ?? 0;
      const cardHtml = html.slice(cardStart, cardStart + 4000);
      const location = cleanText(
        /((?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*,?\s*)+(?:Lagos|Ibadan|Abuja|Kano|Port Harcourt|Benin|Enugu|China|[A-Z][a-z]+))\s*(?:<\/|$)/.exec(
          cardHtml,
        )?.[1] ?? "",
        300,
      );
      const supplierName = cleanText(
        (cardHtml.split('](/stores/')[1] ?? "").match(/>([^<]{2,300})</)?.[1] ?? supplierSlug.replace(/-/g, " "),
        300,
      );
      const availability = /out of stock/i.test(cardHtml) ? "out_of_stock" : "in_stock";

      products.push({
        supplier: {
          sourcePlatform: "ebizan",
          externalKey: supplierSlug,
          name: supplierName || supplierSlug.replace(/-/g, " "),
          // Location is only recorded when the listing states it. Nigeria is never assumed:
          // the marketplace itself lists some sellers located in China.
          country: /china/i.test(location) ? "China" : location ? "Nigeria" : null,
          location: location || null,
          website: new URL(path, "https://ebizan.com").toString(),
        },
        product: {
          externalKey: productSlug,
          name,
          description: null,
          category: category ?? null,
          ...parsePrice(amountRaw, unitRaw),
          images: extractImages(cardHtml),
          sourceUrl: new URL(path, "https://ebizan.com").toString(),
          variants: [],
          stock: availability === "out_of_stock" ? { status: "out_of_stock" } : {},
          moq: {},
          shipping: {},
          availability,
          countryOfOrigin: /china/i.test(location) ? "China" : null,
        },
        retrievedAt: now().toISOString(),
      });
    }

    if (products.length === 0) {
      return { ok: false, message: "No parseable Ebizan listings matched. The markup may have changed — check the adapter." };
    }
    return { ok: true, products };
  },
};

function parsePrice(amountRaw: string, unitRaw: string) {
  const amount = Number.parseFloat(amountRaw.replace(/,/g, ""));
  return {
    price: Number.isFinite(amount) ? amount : null,
    currency: "NGN",
    priceUnit: unitRaw ?? null,
  };
}

function extractImages(cardHtml: string): string[] {
  const urls: string[] = [];
  const pattern = /url=([^&"']+)/g;
  for (const match of cardHtml.matchAll(pattern)) {
    try {
      const decoded = decodeURIComponent(match[1]);
      if (/^https:\/\/ebizan\.s3/.test(decoded) && !urls.includes(decoded)) urls.push(decoded);
    } catch {
      /* malformed encoding — skip */
    }
    if (urls.length >= 3) break;
  }
  return urls.slice(0, 3);
}

// ---------------------------------------------------------------------------------------
// International adapter registry — configured, not hardcoded to one website.
// ---------------------------------------------------------------------------------------
export type InternationalSourceConfig = {
  id: string;
  label: string;
  access: Extract<SupplierAdapter["access"], { model: "authorised_api" }> & {
    /** Supplier adapter implementation, loaded by the registry. */
    adapter: SupplierAdapter;
  };
};

/**
 * Built-in international sources. Each requires its own authorised access — an official
 * API with credentials belonging to an eligible business account holder. An adapter
 * without its credential configured reports itself unavailable rather than scraping.
 */
export const INTERNATIONAL_SOURCES: InternationalSourceConfig[] = [];

/**
 * Resolves the adapters this deployment may use.
 *
 * `internationalSourceId` comes from configuration (env `SUPPLIER_INTERNATIONAL_SOURCE`),
 * never hardcoded. With no configured source the local adapter alone runs, and callers
 * are told so.
 */
export function resolveAdapters(env: Record<string, string | undefined> = process.env): {
  adapters: SupplierAdapter[];
  internationalConfigured: boolean;
  note: string;
} {
  const adapters: SupplierAdapter[] = [ebizanAdapter];
  const internationalId = env.SUPPLIER_INTERNATIONAL_SOURCE?.trim();
  const configured = INTERNATIONAL_SOURCES.find((source) => source.id === internationalId);

  if (configured && env[configured.access.credentialEnv]?.trim()) {
    return {
      adapters: [...adapters, configured.access.adapter],
      internationalConfigured: true,
      note: `International source "${configured.label}" active via authorised API.`,
    };
  }

  return {
    adapters,
    internationalConfigured: false,
    note: configured
      ? `International source "${configured.label}" is selected but ${configured.access.credentialEnv} is not set.`
      : "No international supplier source is configured. Set SUPPLIER_INTERNATIONAL_SOURCE and its API credential.",
  };
}
