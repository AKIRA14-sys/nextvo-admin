/**
 * International suppliers — the second, deliberately separate source.
 *
 * This adapter targets a **signed B2B API** (the shape of Alibaba's Open Platform): an app
 * key + app secret, a base URL that can be pointed at a sandbox or a regional endpoint via
 * `NEXTVO_INTL_SUPPLIER_BASE_URL`, and a request signature.
 *
 * The important behaviour is what happens **without credentials**: `isConfigured()`
 * returns false, `discover()` throws a typed `not_configured` diagnostic, and the crawler
 * records that honestly rather than reporting "0 products found". It does **not** fall
 * back to scraping the HTML site — that would be a different access method wearing this
 * adapter's name, would ignore the platform's terms, and would make an unconfigured
 * system look configured.
 *
 * When the owner's approved Alibaba Open Platform account is connected, the response
 * mapping below is where the vendor-specific field names get translated. Until then it is
 * a faithful, tested request builder with no live endpoint to call.
 */

import { createHmac } from "node:crypto";
import { ImportDiagnosticError } from "../../import-diagnostics";
import { fetchPublicResource } from "../../safe-remote-fetch";
import { SupplierFetchError, SupplierNotConfiguredError } from "../errors";
import type { DiscoveryPage, DiscoveryQuery, DiscoveredProduct, SupplierAdapter } from "../types";

const DEFAULT_BASE = "https://openapi.alibaba.com";
const PRODUCTS_PATH = "/param2/1/com.alibaba.product/alibaba.product.search/";

export type IntlConfig = {
  appKey: string;
  appSecret: string;
  baseUrl: string;
};

export function readIntlConfig(env: Record<string, string | undefined> = process.env): IntlConfig | null {
  const appKey = env.ALIBABA_APP_KEY?.trim();
  const appSecret = env.ALIBABA_APP_SECRET?.trim();
  if (!appKey || !appSecret) return null;
  return {
    appKey,
    appSecret,
    baseUrl: (env.NEXTVO_INTL_SUPPLIER_BASE_URL?.trim() || DEFAULT_BASE).replace(/\/$/, ""),
  };
}

/**
 * Builds the signed query string for one request.
 *
 * The signature is HMAC-SHA1 over the sorted parameters, upper-cased hex — the algorithm
 * the platform documents. Kept as a pure function so it can be unit-tested without a live
 * endpoint, which is the only way to be sure the credential path is correct before an
 * account exists.
 */
export function signRequest(params: Record<string, string>, appSecret: string): string {
  const sorted = Object.keys(params)
    .sort()
    .map((key) => `${key}${params[key]}`)
    .join("");
  return createHmac("sha1", appSecret).update(sorted, "utf8").digest("hex").toUpperCase();
}

export function buildSignedUrl(config: IntlConfig, query: DiscoveryQuery, timestamp: string): string {
  const params: Record<string, string> = {
    app_key: config.appKey,
    method: "alibaba.product.search",
    timestamp,
    sign_method: "hmac-sha1",
    format: "json",
    v: "2.0",
    pageNo: String(Math.max(1, Math.trunc(query.page ?? 1))),
    pageSize: String(Math.min(50, Math.max(1, Math.trunc(query.limit ?? 20)))),
  };
  if (query.search?.trim()) params.keyword = query.search.trim();
  if (query.category?.trim()) params.categoryId = query.category.trim();
  params.sign = signRequest(params, config.appSecret);
  const search = new URLSearchParams(params);
  return `${config.baseUrl}${PRODUCTS_PATH}?${search.toString()}`;
}

type AlibabaProduct = {
  productId?: string | number;
  subject?: string;
  description?: string;
  categoryId?: number;
  imageURLs?: string[];
  price?: string | number;
  currency?: string;
  amountOnSale?: number;
  sellerLoginId?: string;
  companyName?: string;
};

type AlibabaResponse = {
  result?: { products?: AlibabaProduct[]; totalRecords?: number; totalPage?: number };
  error_response?: { code?: number; msg?: string };
};

export function mapIntlProduct(raw: AlibabaProduct): DiscoveredProduct | null {
  if (raw?.productId === undefined || !raw.subject) return null;
  const price = typeof raw.price === "number" ? raw.price : raw.price !== undefined ? Number(raw.price) : null;
  return {
    sourceId: String(raw.productId),
    name: raw.subject,
    description: raw.description ?? null,
    category: raw.categoryId !== undefined ? String(raw.categoryId) : null,
    supplier: raw.companyName ? { sourceId: raw.sellerLoginId ?? "", name: raw.companyName, address: null } : null,
    price: price !== null && Number.isFinite(price) ? price : null,
    currency: raw.currency ?? null,
    stockQuantity: typeof raw.amountOnSale === "number" ? raw.amountOnSale : null,
    inStock: typeof raw.amountOnSale === "number" ? raw.amountOnSale > 0 : null,
    variants: [],
    imageUrls: (raw.imageURLs ?? []).filter((u) => typeof u === "string"),
    url: raw.productId ? `https://www.alibaba.com/product-detail/${raw.productId}.html` : null,
  };
}

export function createInternationalAdapter(config: IntlConfig | null = readIntlConfig()): SupplierAdapter {
  return {
    id: "international",
    label: "International B2B (signed API)",
    isConfigured: () => config !== null,
    notConfiguredReason:
      "ALIBABA_APP_KEY / ALIBABA_APP_SECRET are not set. Add an approved Alibaba Open Platform account to enable international sourcing.",
    async discover(query, signal): Promise<DiscoveryPage> {
      signal?.throwIfAborted();
      if (!config) {
        throw new SupplierNotConfiguredError(
          "international",
          "The international source needs ALIBABA_APP_KEY and ALIBABA_APP_SECRET from an approved Alibaba Open Platform account. It is not configured in this environment.",
        );
      }
      const url = buildSignedUrl(config, query, new Date().toISOString());
      let body: Uint8Array;
      try {
        ({ body } = await fetchPublicResource(
          new URL(url),
          {
            maxBytes: 2 * 1024 * 1024,
            timeoutMs: 15_000,
            maxRedirects: 2,
            accept: "application/json",
            userAgent: "NEXTVO-Admin-Zenitsu/1.0 (+supplier discovery)",
          },
          undefined,
          undefined,
        ));
      } catch (error) {
        const detail =
          error instanceof ImportDiagnosticError ? error.code : error instanceof Error ? error.message : "unknown";
        throw new SupplierFetchError("international", "The international source could not be reached.", detail);
      }
      const payload = JSON.parse(Buffer.from(body).toString("utf8")) as AlibabaResponse;
      if (payload.error_response) {
        throw new SupplierFetchError(
          "international",
          "The international source rejected the request.",
          payload.error_response.msg ?? String(payload.error_response.code ?? ""),
        );
      }
      const products = (payload.result?.products ?? [])
        .map(mapIntlProduct)
        .filter((p): p is DiscoveredProduct => p !== null);
      const totalPage = payload.result?.totalPage ?? null;
      const current = Math.max(1, Math.trunc(query.page ?? 1));
      return {
        products,
        total: payload.result?.totalRecords ?? null,
        nextPage: totalPage !== null && current < totalPage ? current + 1 : null,
      };
    },
  };
}

export const international = createInternationalAdapter();
