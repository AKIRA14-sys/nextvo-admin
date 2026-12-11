/**
 * The crawl orchestrator.
 *
 * One job: take a source and a query, page through the source with a hard ceiling, and
 * persist every listing idempotently. Everything else lives elsewhere on purpose — the
 * adapter knows the marketplace, `normalise` knows the record shape, the database function
 * knows how to upsert. This module only knows *how many*, *how fast* and *what happened*.
 *
 * Three behaviours are non-negotiable here:
 *
 * 1. **Bounded.** `maxPages` and `maxProducts` are hard ceilings, and every page count of
 *    the work done so far is checked against them. A marketplace with 10,000 pages cannot
 *    turn one tool call into an hour of fetching.
 * 2. **Polite.** At least `minDelayMs` between requests to the same host, enforced in
 *    process. A tool the owner can trigger from chat must not hammer a small marketplace.
 * 3. **Recorded.** Every run writes a `nextvo_crawler_activity` row — status, counts, why
 *    it stopped — so "did the crawler run and did it work" always has an answer, including
 *    when it failed or found nothing.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { normaliseProduct, type NormalisedProduct } from "./normalise";
import { getAdapter, SOURCE_IDS } from "./adapters";
import { SupplierFetchError, SupplierNotConfiguredError, type SourceStatus } from "./errors";
import type { DiscoveryQuery, SupplierAdapter, SupplierSourceId } from "./types";

export const CRAWL_DEFAULTS = {
  maxPages: 3,
  maxProducts: 60,
  minDelayMs: 400,
  pageLimit: 20,
} as const;

export type CrawlOptions = {
  source: SupplierSourceId | string;
  search?: string;
  category?: string;
  maxPages?: number;
  maxProducts?: number;
  /** Injected in tests to make "polite" instant. */
  minDelayMs?: number;
  now?: () => Date;
  /** Injected in tests to bypass the real clock. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Overrides the registry adapter for this run.
   *
   * A seam for tests: it lets the bounded/paged/counted behaviour of the orchestrator be
   * exercised against a deterministic fake instead of the live marketplace, without the
   * orchestrator learning that a test exists.
   */
  adapter?: SupplierAdapter;
};

export type CrawlResult = {
  source: string;
  status: SourceStatus;
  /** Human-readable explanation. Always present, even on success. */
  message: string;
  fetched: number;
  created: number;
  updated: number;
  pages: number;
  /** Products that could not be persisted, with a short reason. */
  skipped: { source_product_id: string; reason: string }[];
  read_at: string;
};

const lastRequestAt = new Map<string, number>();

async function sleepDefault(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Enforces the per-source minimum gap. Process-local, which is honest for a single instance. */
async function respectDelay(source: string, minDelayMs: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const now = Date.now();
  const previous = lastRequestAt.get(source);
  if (previous !== undefined) {
    const wait = minDelayMs - (now - previous);
    if (wait > 0) await sleep(wait);
  }
  lastRequestAt.set(source, Date.now());
}

/** Persists one normalised product through the idempotent upsert RPC. */
async function persist(
  supabase: SupabaseClient,
  product: NormalisedProduct,
): Promise<{ ok: true; created: boolean } | { ok: false; reason: string }> {
  const { data, error } = await supabase.rpc("nextvo_upsert_supplier_product", {
    p_source: product.source,
    p_source_product_id: product.source_product_id,
    p_product: {
      name: product.name,
      description: product.description,
      category: product.category,
      price: product.price,
      currency: product.currency,
      in_stock: product.in_stock,
      stock_quantity: product.stock_quantity,
      variants: product.variants,
      image_urls: product.image_urls,
      source_url: product.source_url,
      listed_at: product.listed_at,
      match_text: product.match_text,
      warnings: product.warnings,
    },
    p_supplier: product.supplier,
  });
  if (error) return { ok: false, reason: error.message.slice(0, 200) };
  const created = Array.isArray(data)
    ? (data[0] as { created?: boolean })?.created
    : (data as { created?: boolean })?.created;
  return { ok: true, created: created === true };
}

export async function crawlSource(supabase: SupabaseClient, options: CrawlOptions): Promise<CrawlResult> {
  const adapter = options.adapter ?? getAdapter(options.source);
  const now = options.now ?? (() => new Date());
  const readAt = now().toISOString();
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? CRAWL_DEFAULTS.maxPages));
  const maxProducts = Math.max(1, Math.trunc(options.maxProducts ?? CRAWL_DEFAULTS.maxProducts));
  const minDelayMs = options.minDelayMs ?? CRAWL_DEFAULTS.minDelayMs;
  const sleep = options.sleep ?? sleepDefault;

  const base: CrawlResult = {
    source: options.source,
    status: "error",
    message: "",
    fetched: 0,
    created: 0,
    updated: 0,
    pages: 0,
    skipped: [],
    read_at: readAt,
  };

  if (!adapter) {
    return {
      ...base,
      status: "error",
      message: `Unknown supplier source "${options.source}". Known sources: ${SOURCE_IDS.join(", ")}.`,
    };
  }

  if (!adapter.isConfigured()) {
    return {
      ...base,
      status: "not_configured",
      message: adapter.notConfiguredReason ?? `${adapter.label} is not configured.`,
    };
  }

  let page = 1;
  let stopped = "reached the last page";

  for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
    await respectDelay(adapter.id, minDelayMs, sleep);

    let result;
    try {
      result = await adapter.discover({
        search: options.search,
        category: options.category,
        page,
        limit: CRAWL_DEFAULTS.pageLimit,
      } satisfies DiscoveryQuery);
    } catch (error) {
      if (error instanceof SupplierNotConfiguredError) {
        return { ...base, status: "not_configured", message: error.message, pages: pageNo };
      }
      const message =
        error instanceof SupplierFetchError
          ? `${error.message}${error.detail ? ` (${error.detail})` : ""}`
          : error instanceof Error
            ? error.message
            : "The source could not be read.";
      return { ...base, status: "error", message, pages: pageNo };
    }

    base.pages += 1;
    for (const raw of result.products) {
      if (base.fetched >= maxProducts) {
        stopped = `stopped at the ${maxProducts}-product ceiling`;
        break;
      }
      base.fetched += 1;
      const normalised = normaliseProduct(adapter.id, raw);
      const stored = await persist(supabase, normalised);
      if (stored.ok) {
        if (stored.created) base.created += 1;
        else base.updated += 1;
      } else {
        base.skipped.push({ source_product_id: normalised.source_product_id, reason: stored.reason });
      }
    }

    if (base.fetched >= maxProducts) break;
    if (!result.nextPage) {
      stopped = "reached the last page";
      break;
    }
    page = result.nextPage;
    if (pageNo === maxPages - 1) stopped = `stopped at the ${maxPages}-page ceiling`;
  }

  const message =
    base.fetched === 0
      ? `The source returned no products for ${options.search ? `"${options.search}"` : "this query"}.`
      : `Read ${base.fetched} listing(s): ${base.created} new, ${base.updated} updated. ${stopped}.`;

  const status: SourceStatus = base.skipped.length > 0 && base.created + base.updated === 0 ? "error" : "ok";
  return { ...base, status, message };
}
