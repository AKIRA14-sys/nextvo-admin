/**
 * Ebizan — the first local (Nigeria-first) supplier source.
 *
 * Access method: Ebizan exposes a **public, unauthenticated JSON endpoint** at
 * `/api/marketplace/products`. There is no `robots.txt` (the path 404s) and no login. We
 * call that endpoint directly — no HTML scraping, no headless browser, no credential
 * guessing. `EBIZAN_API_KEY`, if ever set, is sent as a bearer token so the adapter is
 * forward-compatible if Ebizan begins requiring authorised access; it is not required
 * today and the adapter works without it.
 *
 * The endpoint supports `page`, `limit`, `search` and `category` query parameters, which
 * is why `discover()` is a thin mapper rather than a crawler.
 *
 * What Ebizan does NOT publish, and which therefore comes back as `null`:
 *
 *   - **A currency.** `sellingPrice` is a bare integer (e.g. `54054054`). We record it as
 *     an amount with `currency: null`. We do not assume Naira. The marketplace is
 *     Nigeria-oriented but the suppliers on it are frequently not Nigerian (the sample
 *     resolves to a supplier in Baoding, China), so a currency guess would be wrong.
 *   - **A stock flag.** `totalStock` is a number; a listing with `0` sells nothing today.
 */

import { ImportDiagnosticError } from "../../import-diagnostics";
import { fetchPublicResource } from "../../safe-remote-fetch";
import type { DiscoveryPage, DiscoveryQuery, DiscoveredProduct, SupplierAdapter } from "../types";

const BASE_URL = "https://www.ebizan.com";
const PRODUCTS_PATH = "/api/marketplace/products";
const CACHE_TTL_MS = 60_000;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** The `business` object Ebizan nests inside each product. */
type EbizanBusiness = {
  id?: string;
  name?: string;
  storeSlug?: string;
  address?: string;
};

type EbizanProduct = {
  id?: string;
  name?: string;
  productSlug?: string;
  description?: string;
  imageUrl?: string;
  category?: string;
  sellingPrice?: number | string;
  costPrice?: number | string;
  unitOfMeasure?: string;
  createdAt?: string;
  business?: EbizanBusiness;
  totalStock?: number;
  soldCount?: number | null;
};

type EbizanResponse = {
  success?: boolean;
  data?: {
    products?: EbizanProduct[];
    categories?: { name?: string; count?: number }[];
    pagination?: { page?: number; limit?: number; total?: number; totalPages?: number };
  };
};

export type EbizanFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<unknown>;

/**
 * Default transport: reuses the project's SSRF-safe fetcher.
 *
 * Going through `fetchPublicResource` rather than `fetch` means the request inherits the
 * whole existing safety envelope — DNS pinning against rebinding, blocked private
 * ranges, TLS checks, a byte ceiling and a deadline — instead of the crawler opening a
 * second, weaker door to the internet.
 */
async function defaultFetch(
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
): Promise<unknown> {
  const target = new URL(url);
  // Forward only the authorization header into the safe fetcher (the optional bearer
  // token). `accept` and `User-Agent` are set by the fetcher itself and must not be
  // overridden by a caller.
  const headers: Record<string, string> = {};
  if (init.headers.authorization) headers.authorization = init.headers.authorization;
  const { body } = await fetchPublicResource(
    target,
    {
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 15_000,
      maxRedirects: 2,
      accept: "application/json",
      userAgent: "NEXTVO-Admin-Zenitsu/1.0 (+supplier discovery)",
      headers,
    },
    undefined,
    undefined,
  );
  const text = Buffer.from(body).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new ImportDiagnosticError("unsupported_page_format", "Ebizan did not return JSON.");
  }
}

function apiKey(): string | null {
  const key = process.env.EBIZAN_API_KEY?.trim();
  return key ? key : null;
}

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit as number)));
}

function supplierOf(business: EbizanBusiness | undefined): DiscoveredProduct["supplier"] {
  if (!business?.name || !business.id) return null;
  return {
    sourceId: business.id,
    name: business.name,
    address: business.address ?? null,
    // Country is NOT set here: it is inferred from the address by `normalise.ts`, so the
    // inference lives in one place and the adapter does not pre-empt it with a guess.
    url: business.storeSlug ? `${BASE_URL}/store/${business.storeSlug}` : null,
  };
}

export function mapProduct(raw: EbizanProduct): DiscoveredProduct | null {
  if (!raw?.id || !raw.name) return null;
  const price = typeof raw.sellingPrice === "number" && Number.isFinite(raw.sellingPrice) ? raw.sellingPrice : null;
  return {
    sourceId: raw.id,
    name: raw.name,
    description: raw.description ?? null,
    category: raw.category ?? null,
    supplier: supplierOf(raw.business),
    price,
    // Ebizan states no currency. Recording null is the honest value.
    currency: null,
    stockQuantity: typeof raw.totalStock === "number" ? raw.totalStock : null,
    inStock: typeof raw.totalStock === "number" ? raw.totalStock > 0 : null,
    variants: raw.unitOfMeasure ? [raw.unitOfMeasure] : [],
    imageUrls: raw.imageUrl ? [raw.imageUrl] : [],
    url: raw.productSlug ? `${BASE_URL}/product/${raw.productSlug}` : null,
    listedAt: raw.createdAt ?? null,
  };
}

/**
 * Creates the Ebizan adapter.
 *
 * The `fetcher` parameter exists so tests can drive the adapter deterministically with
 * recorded fixtures instead of depending on the live marketplace. Production always uses
 * the default (the SSRF-safe fetcher).
 */
export function createEbizanAdapter(fetcher: EbizanFetch = defaultFetch): SupplierAdapter {
  const cache = new Map<string, { at: number; value: DiscoveryPage }>();

  async function request(query: DiscoveryQuery, signal?: AbortSignal): Promise<DiscoveryPage> {
    const page = Math.max(1, Math.trunc(query.page ?? 1));
    const limit = clampLimit(query.limit);
    const url = new URL(PRODUCTS_PATH, BASE_URL);
    url.searchParams.set("page", String(page));
    url.searchParams.set("limit", String(limit));
    if (query.search?.trim()) url.searchParams.set("search", query.search.trim());
    if (query.category?.trim()) url.searchParams.set("category", query.category.trim());

    const headers: Record<string, string> = { accept: "application/json" };
    const key = apiKey();
    if (key) headers.authorization = `Bearer ${key}`;

    const payload = (await fetcher(url.toString(), { headers, signal })) as EbizanResponse;
    if (!payload || payload.success === false || !payload.data) {
      throw new ImportDiagnosticError("unsupported_page_format", "Ebizan returned an unexpected payload.");
    }

    const products = (payload.data.products ?? []).map(mapProduct).filter((p): p is DiscoveredProduct => p !== null);
    const pagination = payload.data.pagination ?? {};
    const totalPages = typeof pagination.totalPages === "number" ? pagination.totalPages : null;
    const currentPage = typeof pagination.page === "number" ? pagination.page : page;

    return {
      products,
      total: typeof pagination.total === "number" ? pagination.total : null,
      nextPage: totalPages !== null && currentPage < totalPages ? currentPage + 1 : null,
    };
  }

  return {
    id: "ebizan",
    label: "Ebizan (Nigeria-first marketplace)",
    // Public endpoint: always reachable, key optional.
    isConfigured: () => true,
    async discover(query, signal) {
      const cacheKey = JSON.stringify({
        s: query.search ?? "",
        c: query.category ?? "",
        p: query.page ?? 1,
        l: query.limit ?? DEFAULT_LIMIT,
      });
      const hit = cache.get(cacheKey);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
      const value = await request(query, signal);
      cache.set(cacheKey, { at: Date.now(), value });
      return value;
    },
    async details(sourceId, signal) {
      // Ebizan offers no single-product endpoint; search by name resolves it well enough,
      // and the caller (crawl.ts) knows that and treats a miss as "not found", not "gone".
      const page = await request({ search: sourceId, limit: 20 }, signal);
      return page.products.find((p) => p.sourceId === sourceId) ?? null;
    },
    async categories(signal) {
      const payload = (await fetcher(new URL(PRODUCTS_PATH, BASE_URL).toString(), {
        headers: { accept: "application/json" },
        signal,
      })) as EbizanResponse;
      return (payload.data?.categories ?? [])
        .filter((c): c is { name: string; count?: number } => Boolean(c?.name))
        .map((c) => ({ name: c.name, count: typeof c.count === "number" ? c.count : null }));
    },
  };
}

export const ebizan = createEbizanAdapter();
