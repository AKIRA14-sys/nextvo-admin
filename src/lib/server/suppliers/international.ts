/**
 * International supplier adapter — configuration-driven, never hard-coded to one site.
 *
 * The brief for this connector is explicit about what it must *not* do: no crawling of
 * marketplaces that require an account, contractual acceptance or that block automated
 * access. So this adapter has exactly two access modes, both of which require the owner
 * to have done something first:
 *
 * 1. **`api`** — an authorised API. Set `INTL_SUPPLIER_API_URL` (a URL template with
 *    `{query}` / `{category}` placeholders) and `INTL_SUPPLIER_API_KEY`. The key is read
 *    server-side only. Field mapping lives in the source row's `config.fieldMap`, so a
 *    different provider can be wired up without touching this file.
 *
 * 2. **`permitted-html`** — HTML retrieval for a host the owner has written permission
 *    to automate. The host must appear in `SUPPLIER_CRAWLER_PERMISSION_HOSTS`. Without
 *    that entry the adapter refuses, every time, with the reason spelled out. This is a
 *    deliberate gate: permission is an owner decision recorded in the environment, not
 *    something the crawler grants itself.
 *
 * Account creation, age gates and contractual acceptance are out of scope entirely and
 * are the responsibility of an eligible adult business account holder.
 */

import { extractSupplierProduct } from "@/lib/server/product-extractors";
import {
  cleanUntrustedText,
  normaliseImageUrl,
  parsePrice,
  parseStockStatus,
  productSourceKey,
  supplierSourceKey,
} from "./normalise";
import { CrawlerRefusal, fetchPage } from "./http";
import type {
  AdapterContext,
  AdapterOutcome,
  AdapterRequest,
  DiscoveredProduct,
  DiscoveredSupplier,
  SourceRow,
  SupplierAdapter,
} from "./types";

export const INTERNATIONAL_KEY = "international";

/** Default field mapping for a generic `{results: [...]}` API response. */
const DEFAULT_FIELD_MAP: Record<string, string> = {
  results: "results",
  name: "title",
  url: "url",
  description: "description",
  category: "category",
  brand: "brand",
  sku: "sku",
  price: "price",
  currency: "currency",
  priceUnit: "unit",
  supplier: "supplier",
  supplierUrl: "supplier_url",
  location: "location",
  country: "country",
  countryOfOrigin: "country_of_origin",
  moq: "moq",
  shipping: "shipping",
  verification: "verification",
  stock: "stock",
  images: "images",
  variants: "variants",
  signals: "signals",
};

function fieldMapFor(row: SourceRow | null | undefined): Record<string, string> {
  const configured = row?.config?.fieldMap;
  if (configured && typeof configured === "object" && !Array.isArray(configured)) {
    return { ...DEFAULT_FIELD_MAP, ...(configured as Record<string, string>) };
  }
  return DEFAULT_FIELD_MAP;
}

function permissionHosts(env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    (env.SUPPLIER_CRAWLER_PERMISSION_HOSTS ?? "")
      .split(",")
      .map((entry) =>
        entry
          .trim()
          .toLowerCase()
          .replace(/^www\./, ""),
      )
      .filter(Boolean),
  );
}

function stringOf(value: unknown): string | null {
  if (typeof value === "string") return cleanUntrustedText(value, 2000) || null;
  if (typeof value === "number") return String(value);
  return null;
}

function listOfStrings(value: unknown, max = 8): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) =>
      typeof entry === "string"
        ? entry
        : typeof entry === "object" && entry
          ? stringOf((entry as Record<string, unknown>).url)
          : null,
    )
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, max);
}

export const internationalAdapter: SupplierAdapter = {
  key: INTERNATIONAL_KEY,
  label: "International wholesale source",
  accessMode: "api",

  status(ctx: AdapterContext) {
    const row = ctx.sourceRow;
    const mode = row?.access_mode ?? "api";
    if (!row?.enabled) return { ready: false, reason: "The international source is disabled in supplier sources." };

    if (mode === "api") {
      const url = ctx.env.INTL_SUPPLIER_API_URL?.trim();
      const key = ctx.env.INTL_SUPPLIER_API_KEY?.trim();
      if (!url) {
        return {
          ready: false,
          reason:
            "INTL_SUPPLIER_API_URL is not set. Point it at an authorised wholesale API (with {query}/{category} placeholders) and set INTL_SUPPLIER_API_KEY.",
        };
      }
      if (!key) return { ready: false, reason: "INTL_SUPPLIER_API_KEY is not set. The API key stays server-side." };
      return { ready: true, reason: "Authorised API configured." };
    }

    const baseUrl = row.base_url?.trim();
    if (!baseUrl) return { ready: false, reason: "The international source has no base URL configured." };
    const hosts = permissionHosts(ctx.env);
    let host = "";
    try {
      host = new URL(baseUrl).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return { ready: false, reason: "The configured base URL is not a valid URL." };
    }
    if (!hosts.has(host)) {
      return {
        ready: false,
        reason: `Written permission for ${host} is not recorded. Add it to SUPPLIER_CRAWLER_PERMISSION_HOSTS to enable HTML retrieval.`,
      };
    }
    return { ready: true, reason: `Permission recorded for ${host}.` };
  },

  async search(request: AdapterRequest, ctx: AdapterContext): Promise<AdapterOutcome> {
    const readiness = this.status(ctx);
    if (!readiness.ready) return { ok: false, failure: "misconfigured", message: readiness.reason };

    const row = ctx.sourceRow ?? null;
    const mode = row?.access_mode ?? "api";
    return mode === "api" ? searchApi(request, ctx, row) : searchPermittedHtml(request, ctx, row);
  },
};

// -------------------------------------------------------------------------------------
// Authorised API mode
// -------------------------------------------------------------------------------------

async function searchApi(request: AdapterRequest, ctx: AdapterContext, row: SourceRow | null): Promise<AdapterOutcome> {
  const template = ctx.env.INTL_SUPPLIER_API_URL?.trim();
  const key = ctx.env.INTL_SUPPLIER_API_KEY?.trim();
  if (!template || !key) {
    return { ok: false, failure: "misconfigured", message: "The international API is not configured." };
  }

  const url = new URL(
    template
      .replace("{query}", encodeURIComponent(request.query ?? ""))
      .replace("{category}", encodeURIComponent(request.category ?? "")),
  );
  const doFetch = ctx.fetchImpl ?? fetch;
  try {
    const response = await doFetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        failure: "refused",
        message: "The supplier API rejected the credentials. Nothing was retried.",
      };
    }
    if (response.status === 429) {
      return { ok: false, failure: "refused", message: "The supplier API rate-limited the request." };
    }
    if (!response.ok) {
      return { ok: false, failure: "unavailable", message: `The supplier API responded with ${response.status}.` };
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const map = fieldMapFor(row);
    const rawResults = payload[map.results];
    if (!Array.isArray(rawResults)) {
      return { ok: false, failure: "unavailable", message: `The supplier API response has no "${map.results}" array.` };
    }

    const suppliers: DiscoveredSupplier[] = [];
    const supplierKeys = new Set<string>();
    const products: DiscoveredProduct[] = [];
    const limit = Math.min(Math.max(request.limit, 1), 40);

    for (const entry of rawResults.slice(0, limit)) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const name = stringOf(item[map.name]);
      const sourceUrl = stringOf(item[map.url]);
      if (!name || !sourceUrl) continue;

      const supplierName = stringOf(item[map.supplier]) ?? "Unknown supplier";
      const supplierUrl = stringOf(item[map.supplierUrl]);
      const supplierKey = supplierSourceKey({
        platform: INTERNATIONAL_KEY,
        url: supplierUrl,
        name: supplierName,
      });
      if (!supplierKeys.has(supplierKey)) {
        supplierKeys.add(supplierKey);
        suppliers.push({
          sourcePlatform: INTERNATIONAL_KEY,
          sourceKey: supplierKey,
          name: supplierName,
          country: stringOf(item[map.country]),
          location: stringOf(item[map.location]),
          website: supplierUrl,
          sourceUrl: supplierUrl,
          verification: stringOf(item[map.verification]),
          contact: {},
          status: "active",
        });
      }

      const priceRaw = item[map.price];
      const priceText = typeof priceRaw === "number" ? String(priceRaw) : ((priceRaw as string) ?? "");
      const parsed = parsePrice(priceText);
      const declaredCurrency = stringOf(item[map.currency]);
      const currency = (declaredCurrency ?? parsed.currency ?? "USD").toUpperCase().slice(0, 3);

      products.push({
        sourcePlatform: INTERNATIONAL_KEY,
        sourceKey: productSourceKey(sourceUrl),
        supplierKey,
        supplierName,
        name,
        description: stringOf(item[map.description]),
        category: stringOf(item[map.category]),
        brand: stringOf(item[map.brand]),
        sku: stringOf(item[map.sku]),
        price: parsed.amount ?? (typeof priceRaw === "number" ? priceRaw : null),
        currency: /^[A-Z]{3}$/.test(currency) ? currency : "USD",
        priceUnit: stringOf(item[map.priceUnit]) ?? parsed.unit,
        images: listOfStrings(item[map.images]).map((value) => normaliseImageUrl(value) ?? value),
        variants: listOfStrings(item[map.variants]),
        stockStatus: parseStockStatus(stringOf(item[map.stock])),
        stockNote: stringOf(item[map.stock]),
        moq: stringOf(item[map.moq]),
        shipping: stringOf(item[map.shipping]),
        countryOfOrigin: stringOf(item[map.countryOfOrigin]) ?? stringOf(item[map.country]),
        location: stringOf(item[map.location]),
        signals: {
          evidence: "Published by the supplier API. Not a sales figure.",
        },
        sourceUrl,
      });
    }

    return {
      ok: true,
      products,
      suppliers,
      pagesFetched: 1,
      notes: ["Read from the configured authorised API."],
    };
  } catch {
    return { ok: false, failure: "unavailable", message: "The supplier API could not be reached." };
  }
}

// -------------------------------------------------------------------------------------
// Written-permission HTML mode
// -------------------------------------------------------------------------------------

async function searchPermittedHtml(
  request: AdapterRequest,
  ctx: AdapterContext,
  row: SourceRow | null,
): Promise<AdapterOutcome> {
  const baseUrl = row?.base_url?.trim();
  if (!baseUrl) return { ok: false, failure: "misconfigured", message: "No base URL configured for HTML retrieval." };

  const origin = new URL(baseUrl).origin;
  const host = new URL(baseUrl).hostname.toLowerCase().replace(/^www\./, "");
  if (!permissionHosts(ctx.env).has(host)) {
    return {
      ok: false,
      failure: "refused",
      message: `Written permission for ${host} is not recorded in SUPPLIER_CRAWLER_PERMISSION_HOSTS.`,
    };
  }

  const pathTemplate = typeof row?.config?.searchPath === "string" ? row.config.searchPath : "/search?q={query}";
  const searchUrl = new URL(
    pathTemplate
      .replace("{query}", encodeURIComponent(request.query ?? ""))
      .replace("{category}", encodeURIComponent(request.category ?? "")),
    origin,
  );

  let page;
  try {
    page = await fetchPage(searchUrl, ctx);
  } catch (error) {
    if (error instanceof CrawlerRefusal) {
      const refused =
        error.reason === "blocked" || error.reason === "robots_disallowed" || error.reason === "rate_limited";
      return { ok: false, failure: refused ? "refused" : "unavailable", message: error.message };
    }
    return { ok: false, failure: "unavailable", message: "The supplier page could not be retrieved." };
  }

  // Structured data first: JSON-LD Product blocks are the most stable contract a
  // permitted source can offer, and they carry price and currency without heuristics.
  const products: DiscoveredProduct[] = [];
  const suppliers: DiscoveredSupplier[] = [];
  const supplierKeys = new Set<string>();
  const seen = new Set<string>();

  for (const match of page.html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed) ? parsed : [parsed];
    for (const node of nodes) {
      const record = node as Record<string, unknown>;
      const type = String(record["@type"] ?? "");
      if (!/product/i.test(type)) continue;
      const name = stringOf(record.name);
      const sourceUrl = stringOf(record.url) ?? null;
      if (!name || !sourceUrl) continue;
      if (seen.has(productSourceKey(sourceUrl))) continue;
      seen.add(productSourceKey(sourceUrl));

      const offers = (record.offers ?? {}) as Record<string, unknown>;
      const priceRaw = offers.price ?? offers.lowPrice;
      const price = typeof priceRaw === "number" ? priceRaw : parsePrice(String(priceRaw ?? "")).amount;
      const currency = stringOf(offers.priceCurrency)?.toUpperCase().slice(0, 3) ?? "USD";
      const brandRaw = record.brand;
      const brand =
        typeof brandRaw === "string"
          ? cleanUntrustedText(brandRaw, 120)
          : stringOf((brandRaw as Record<string, unknown>)?.name);
      const imageList = listOfStrings(record.image);
      const supplierName =
        stringOf((record.offers as Record<string, unknown> | undefined)?.seller) ?? "Unknown supplier";

      const supplierKey = supplierSourceKey({ platform: INTERNATIONAL_KEY, url: sourceUrl, name: supplierName });
      if (!supplierKeys.has(supplierKey)) {
        supplierKeys.add(supplierKey);
        suppliers.push({
          sourcePlatform: INTERNATIONAL_KEY,
          sourceKey: supplierKey,
          name: supplierName,
          country: null,
          location: null,
          website: null,
          sourceUrl: null,
          verification: null,
          contact: {},
          status: "active",
        });
      }

      products.push({
        sourcePlatform: INTERNATIONAL_KEY,
        sourceKey: productSourceKey(sourceUrl),
        supplierKey,
        supplierName,
        name,
        description: stringOf(record.description),
        category: null,
        brand,
        sku: stringOf(record.sku),
        price,
        currency: /^[A-Z]{3}$/.test(currency) ? currency : "USD",
        priceUnit: null,
        images: imageList.map((value) => normaliseImageUrl(value) ?? value).filter(Boolean),
        variants: [],
        stockStatus: parseStockStatus(stringOf(offers.availability)),
        stockNote: stringOf(offers.availability),
        moq: null,
        shipping: null,
        countryOfOrigin: null,
        location: null,
        signals: { evidence: "Published in the source's structured data. Not a sales figure." },
        sourceUrl,
      });
    }
  }

  const notes = [`Read from ${host} under recorded written permission. Only public, structured listing data was used.`];
  if (products.length === 0) {
    notes.push("No structured product data was found on the page; nothing was inferred from layout alone.");
  }

  return { ok: true, products, suppliers, pagesFetched: 1, notes };
}

/** Exposed for the status screen: which mode the source would run in today. */
export function internationalAccessSummary(env: NodeJS.ProcessEnv, row: SourceRow | null): string {
  const adapter = internationalAdapter;
  return adapter.status({ env, sourceRow: row }).reason;
}

/** Kept so a future detail-page enrichment path can reuse the shared extractor. */
export const extractPermittedDetail = extractSupplierProduct;
