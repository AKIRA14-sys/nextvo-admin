/**
 * The supplier discovery service: adapters in, durable records out.
 *
 * Everything that must be true for *every* source lives here, so an adapter cannot
 * forget it:
 *
 * - **Rate limit first** (database-backed, survives a cold start), then the run row,
 *   so a refused run is still recorded.
 * - **Dedupe through the database's unique keys**, never through a code-level cache:
 *   two runs of the same listing produce one row with a refreshed timestamp.
 * - **Update, don't duplicate.** An existing listing is updated only when a published
 *   field actually changed; `last_updated_at` means "the source said something new",
 *   not "we looked again".
 * - **Every outcome is a row**: completed, refused, failed — with counts and errors.
 * - **Nothing here writes to `products`.** A candidate goes to the review queue and
 *   waits for the owner.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { ebizanAdapter } from "./ebizan";
import { internationalAdapter } from "./international";
import { classifyMatch, comparePrices, type MatchClass, type ResearchProduct } from "./matching";
import { cleanUntrustedText, validateDiscoveredProduct } from "./normalise";
import type { AdapterContext, DiscoveredProduct, DiscoveredSupplier, SourceRow, SupplierAdapter } from "./types";

export const ADAPTERS: Record<string, SupplierAdapter> = {
  [ebizanAdapter.key]: ebizanAdapter,
  [internationalAdapter.key]: internationalAdapter,
};

export const MAX_DISCOVERY_LIMIT = 40;
/** Database-backed ceiling per source per hour. */
export const DEFAULT_RATE_LIMIT = { max: 10, windowSeconds: 3600 };

export type DiscoveryStatus = "completed" | "refused" | "failed" | "rate_limited" | "misconfigured";

export type DiscoveryOutcome = {
  status: DiscoveryStatus;
  source: string;
  query: string | null;
  category: string | null;
  runId: number | null;
  discovered: number;
  created: number;
  updated: number;
  suppliers: number;
  notes: string[];
  error: string | null;
  durationMs: number;
};

function failureOutcome(status: DiscoveryStatus, error: string, startedAt: number): DiscoveryOutcome {
  return {
    status,
    source: "",
    query: null,
    category: null,
    runId: null,
    discovered: 0,
    created: 0,
    updated: 0,
    suppliers: 0,
    notes: [],
    error,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

async function startRun(
  supabase: SupabaseClient,
  source: string,
  query: string | null,
  category: string | null,
): Promise<number | null> {
  const { data, error } = await supabase
    .from("nextvo_crawler_runs")
    .insert({
      source,
      query,
      search_request: [query, category].filter(Boolean).join(" / ") || null,
      status: "running",
    })
    .select("id")
    .single();
  if (error) return null;
  return (data as { id: number }).id;
}

async function finishRun(
  supabase: SupabaseClient,
  runId: number | null,
  fields: {
    status: "completed" | "failed" | "refused";
    discovered: number;
    created: number;
    updated: number;
    error: string | null;
    startedAt: number;
  },
): Promise<void> {
  if (runId === null) return;
  await supabase
    .from("nextvo_crawler_runs")
    .update({
      status: fields.status,
      records_discovered: fields.discovered,
      records_new: fields.created,
      records_updated: fields.updated,
      error: fields.error ? cleanUntrustedText(fields.error, 500) : null,
      completed_at: new Date().toISOString(),
      duration_ms: Math.max(0, Date.now() - fields.startedAt),
    })
    .eq("id", runId);
}

async function loadSourceRow(supabase: SupabaseClient, key: string): Promise<SourceRow | null> {
  const { data, error } = await supabase.from("nextvo_supplier_sources").select("*").eq("key", key).maybeSingle();
  if (error || !data) return null;
  return data as SourceRow;
}

/** Whether the database rate limit still allows a run for this source. */
async function rateLimitAllows(
  supabase: SupabaseClient,
  source: string,
): Promise<{ allowed: boolean; reason?: string }> {
  const { data, error } = await supabase.rpc("nextvo_crawler_rate_allow", {
    p_source: source,
    p_max: DEFAULT_RATE_LIMIT.max,
    p_window_seconds: DEFAULT_RATE_LIMIT.windowSeconds,
  });
  if (error) {
    // A limit that cannot be read must not silently become "unlimited". The run is
    // refused and the owner is told the function is missing.
    return {
      allowed: false,
      reason: `The crawler rate-limit function is unavailable (${error.message}). Apply the supplier-intelligence migration.`,
    };
  }
  if (data !== true) {
    return {
      allowed: false,
      reason: `Crawler limit reached for ${source}: ${DEFAULT_RATE_LIMIT.max} runs per ${DEFAULT_RATE_LIMIT.windowSeconds / 60} minutes. Wait, then try again.`,
    };
  }
  return { allowed: true };
}

/**
 * Runs one discovery against one source and persists the result.
 *
 * Never throws: every failure path returns a status the caller (a ZENITSU tool or an
 * API route) must surface honestly.
 */
export async function runDiscovery(options: {
  supabase: SupabaseClient;
  source: string;
  query?: string;
  category?: string;
  limit?: number;
  detailPages?: number;
  env?: NodeJS.ProcessEnv;
  adapterContext?: Partial<AdapterContext>;
}): Promise<DiscoveryOutcome> {
  const startedAt = Date.now();
  const source = options.source;
  const query = options.query?.trim() || null;
  const category = options.category?.trim() || null;
  const limit = Math.min(Math.max(options.limit ?? 12, 1), MAX_DISCOVERY_LIMIT);

  const adapter = ADAPTERS[source];
  if (!adapter) {
    return failureOutcome("misconfigured", `No supplier source named "${source}".`, startedAt);
  }

  const supabase = options.supabase;
  const sourceRow = await loadSourceRow(supabase, source);
  if (sourceRow && !sourceRow.enabled) {
    return failureOutcome("misconfigured", `The ${source} source is disabled.`, startedAt);
  }

  const rate = await rateLimitAllows(supabase, source);
  if (!rate.allowed) {
    const runId = await startRun(supabase, source, query, category);
    await finishRun(supabase, runId, {
      status: "refused",
      discovered: 0,
      created: 0,
      updated: 0,
      error: rate.reason ?? "Rate limit reached.",
      startedAt,
    });
    return failureOutcome("rate_limited", rate.reason ?? "Rate limit reached.", startedAt);
  }

  const runId = await startRun(supabase, source, query, category);

  const ctx: AdapterContext = {
    env: options.env ?? process.env,
    sourceRow,
    ...options.adapterContext,
  };

  const readiness = adapter.status(ctx);
  if (!readiness.ready) {
    await finishRun(supabase, runId, {
      status: "failed",
      discovered: 0,
      created: 0,
      updated: 0,
      error: readiness.reason,
      startedAt,
    });
    return failureOutcome("misconfigured", readiness.reason, startedAt);
  }

  let outcome;
  try {
    outcome = await adapter.search(
      { query: query ?? undefined, category: category ?? undefined, limit, detailPages: options.detailPages },
      ctx,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "The crawler failed.";
    await finishRun(supabase, runId, {
      status: "failed",
      discovered: 0,
      created: 0,
      updated: 0,
      error: message,
      startedAt,
    });
    return failureOutcome("failed", message, startedAt);
  }

  if (!outcome.ok) {
    const status = outcome.failure === "refused" ? "refused" : "failed";
    await finishRun(supabase, runId, {
      status,
      discovered: 0,
      created: 0,
      updated: 0,
      error: outcome.message,
      startedAt,
    });
    return failureOutcome(outcome.failure === "refused" ? "refused" : "failed", outcome.message, startedAt);
  }

  const persistence = await persistDiscovery(supabase, source, outcome.suppliers, outcome.products);
  await finishRun(supabase, runId, {
    status: "completed",
    discovered: outcome.products.length,
    created: persistence.created,
    updated: persistence.updated,
    error: null,
    startedAt,
  });

  return {
    status: "completed",
    source,
    query,
    category,
    runId,
    discovered: outcome.products.length,
    created: persistence.created,
    updated: persistence.updated,
    suppliers: persistence.suppliers,
    notes: [...outcome.notes, ...persistence.notes],
    error: null,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

/** Which published fields changed, for `last_updated_at` honesty. */
function changedFields(existing: DiscoveredProduct, incoming: DiscoveredProduct): boolean {
  const comparable = (product: DiscoveredProduct) =>
    JSON.stringify({
      name: product.name,
      description: product.description,
      category: product.category,
      brand: product.brand,
      sku: product.sku,
      price: product.price,
      currency: product.currency,
      priceUnit: product.priceUnit,
      images: product.images,
      variants: product.variants,
      stockStatus: product.stockStatus,
      stockNote: product.stockNote,
      moq: product.moq,
      shipping: product.shipping,
      countryOfOrigin: product.countryOfOrigin,
      location: product.location,
      signals: product.signals,
    });
  return comparable(existing) !== comparable(incoming);
}

async function persistDiscovery(
  supabase: SupabaseClient,
  platform: string,
  suppliers: DiscoveredSupplier[],
  products: DiscoveredProduct[],
): Promise<{ created: number; updated: number; suppliers: number; notes: string[] }> {
  const notes: string[] = [];
  const now = new Date().toISOString();

  // 1. Suppliers, upserted on their unique key.
  const supplierRows = suppliers.map((supplier) => ({
    source_platform: supplier.sourcePlatform,
    source_key: supplier.sourceKey,
    name: cleanUntrustedText(supplier.name, 200),
    country: supplier.country,
    location: supplier.location,
    website: supplier.website,
    verification: supplier.verification,
    contact: supplier.contact,
    status: supplier.status,
    source_url: supplier.sourceUrl,
    last_checked_at: now,
  }));
  if (supplierRows.length) {
    const { error } = await supabase
      .from("nextvo_suppliers")
      .upsert(supplierRows, { onConflict: "source_platform,source_key" });
    if (error) notes.push(`Suppliers could not be saved: ${error.message}`);
  }

  // 2. Resolve supplier ids for the products' foreign keys.
  const supplierKeys = [...new Set(products.map((product) => product.supplierKey))];
  const idByKey = new Map<string, string>();
  if (supplierKeys.length) {
    const { data, error } = await supabase
      .from("nextvo_suppliers")
      .select("id,source_key")
      .eq("source_platform", platform)
      .in("source_key", supplierKeys);
    if (error) notes.push(`Supplier ids could not be read: ${error.message}`);
    for (const row of (data ?? []) as Array<{ id: string; source_key: string }>) idByKey.set(row.source_key, row.id);
  }

  // 3. Validate before writing. A malformed listing is skipped and named, not coerced.
  const valid: DiscoveredProduct[] = [];
  for (const product of products) {
    const check = validateDiscoveredProduct(product);
    if (check.ok) valid.push(product);
    else notes.push(`Skipped: ${check.reason}.`);
  }

  // 4. Existing rows for these keys, so the write is insert-or-update, not blind insert.
  const keys = valid.map((product) => product.sourceKey);
  const existingByKey = new Map<string, { id: string; product: DiscoveredProduct }>();
  if (keys.length) {
    const { data, error } = await supabase
      .from("nextvo_supplier_products")
      .select("*")
      .eq("source_platform", platform)
      .in("source_key", keys);
    if (error) notes.push(`Existing listings could not be read: ${error.message}`);
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const mapped = rowToProduct(row);
      if (mapped) existingByKey.set(mapped.sourceKey, { id: String(row.id), product: mapped });
    }
  }

  let created = 0;
  let updated = 0;
  const toInsert: Array<Record<string, unknown>> = [];
  const toUpdate: Array<{ id: string; row: Record<string, unknown>; changed: boolean }> = [];

  for (const product of valid) {
    const supplierId = idByKey.get(product.supplierKey);
    if (!supplierId) {
      notes.push(`Skipped "${product.name}": its supplier could not be resolved.`);
      continue;
    }
    const row = {
      supplier_id: supplierId,
      source_platform: platform,
      source_key: product.sourceKey,
      name: cleanUntrustedText(product.name, 300),
      description: product.description,
      category: product.category,
      brand: product.brand,
      sku: product.sku,
      price: product.price,
      currency: product.currency,
      price_unit: product.priceUnit,
      images: product.images,
      variants: product.variants,
      stock_status: product.stockStatus,
      stock_note: product.stockNote,
      moq: product.moq,
      shipping: product.shipping,
      country_of_origin: product.countryOfOrigin,
      location: product.location,
      signals: product.signals,
      source_url: product.sourceUrl,
      last_discovered_at: now,
    };
    const existing = existingByKey.get(product.sourceKey);
    if (!existing) {
      toInsert.push(row);
      created += 1;
    } else {
      const changed = changedFields(existing.product, product);
      if (changed) updated += 1;
      toUpdate.push({ id: existing.id, row: { ...row, last_updated_at: changed ? now : undefined }, changed });
    }
  }

  if (toInsert.length) {
    const { error } = await supabase.from("nextvo_supplier_products").insert(toInsert);
    if (error) notes.push(`New listings could not be saved: ${error.message}`);
  }
  for (const entry of toUpdate) {
    if (!entry.changed) {
      // Only the discovery timestamp moves; the source published nothing new.
      await supabase.from("nextvo_supplier_products").update({ last_discovered_at: now }).eq("id", entry.id);
      continue;
    }
    // `changed` is true on this path, so entry.row carries `last_updated_at: now` —
    // the timestamp that says this listing actually changed. An unchanged listing never
    // reaches here; it was handled above with a discovery-timestamp-only update.
    const { error } = await supabase.from("nextvo_supplier_products").update(entry.row).eq("id", entry.id);
    if (error) notes.push(`An existing listing could not be updated: ${error.message}`);
  }

  return { created, updated, suppliers: supplierRows.length, notes };
}

function rowToProduct(row: Record<string, unknown>): DiscoveredProduct | null {
  if (typeof row.source_key !== "string" || typeof row.name !== "string") return null;
  return {
    sourcePlatform: String(row.source_platform ?? ""),
    sourceKey: row.source_key,
    supplierKey: String(row.supplier_id ?? ""),
    supplierName: "",
    name: row.name,
    description: (row.description as string | null) ?? null,
    category: (row.category as string | null) ?? null,
    brand: (row.brand as string | null) ?? null,
    sku: (row.sku as string | null) ?? null,
    price: row.price === null || row.price === undefined ? null : Number(row.price),
    currency: String(row.currency ?? "NGN"),
    priceUnit: (row.price_unit as string | null) ?? null,
    images: Array.isArray(row.images) ? (row.images as string[]) : [],
    variants: Array.isArray(row.variants) ? (row.variants as string[]) : [],
    stockStatus: (row.stock_status as DiscoveredProduct["stockStatus"]) ?? "unknown",
    stockNote: (row.stock_note as string | null) ?? null,
    moq: (row.moq as string | null) ?? null,
    shipping: (row.shipping as string | null) ?? null,
    countryOfOrigin: (row.country_of_origin as string | null) ?? null,
    location: (row.location as string | null) ?? null,
    signals: (row.signals as Record<string, unknown>) ?? {},
    sourceUrl: String(row.source_url ?? ""),
  };
}

// -------------------------------------------------------------------------------------
// Matching
// -------------------------------------------------------------------------------------

/**
 * Matches the products of one research row against stored supplier listings, and keeps
 * the result. Pairs below the `possible` floor are not stored — "no reliable match" is
 * reported as an absence with a count, not as thousands of `none` rows.
 */
export async function matchResearchToSuppliers(
  supabase: SupabaseClient,
  options: { researchId: string; limitPerProduct?: number },
): Promise<{
  ok: boolean;
  matched: number;
  exact: number;
  strong: number;
  possible: number;
  candidatesConsidered: number;
  researchProducts: number;
  error?: string;
}> {
  const { data: research, error: researchError } = await supabase
    .from("nextvo_product_research")
    .select("id,query,category,findings")
    .eq("id", options.researchId)
    .maybeSingle();
  if (researchError)
    return {
      ok: false,
      matched: 0,
      exact: 0,
      strong: 0,
      possible: 0,
      candidatesConsidered: 0,
      researchProducts: 0,
      error: researchError.message,
    };
  if (!research)
    return {
      ok: false,
      matched: 0,
      exact: 0,
      strong: 0,
      possible: 0,
      candidatesConsidered: 0,
      researchProducts: 0,
      error: "That research row does not exist.",
    };

  const findings = Array.isArray((research as { findings?: unknown }).findings)
    ? ((research as { findings: unknown[] }).findings as Array<Record<string, unknown>>)
    : [];

  const researchProducts: ResearchProduct[] = [];
  for (const [index, finding] of findings.entries()) {
    const name =
      typeof finding.name === "string" ? finding.name : typeof finding.title === "string" ? finding.title : null;
    if (!name) continue;
    researchProducts.push({
      key: typeof finding.key === "string" ? finding.key : `f${index}`,
      name,
      brand: typeof finding.brand === "string" ? finding.brand : null,
      model: typeof finding.model === "string" ? finding.model : null,
      sku: typeof finding.sku === "string" ? finding.sku : null,
      category: typeof finding.category === "string" ? finding.category : null,
      imageUrls: Array.isArray(finding.images) ? (finding.images as string[]) : [],
    });
  }
  if (researchProducts.length === 0) {
    return { ok: true, matched: 0, exact: 0, strong: 0, possible: 0, candidatesConsidered: 0, researchProducts: 0 };
  }

  // Candidate supplier listings: name overlap with the research product's distinctive
  // tokens, plus anything already stored against this research row.
  const limitPerProduct = Math.min(Math.max(options.limitPerProduct ?? 6, 1), 20);
  const candidateIds = new Set<string>();
  const candidateRows: Array<Record<string, unknown>> = [];

  for (const product of researchProducts) {
    const tokens = [
      ...new Set(
        product.name
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/),
      ),
    ]
      .filter((token) => token.length >= 4)
      .slice(0, 4);
    if (tokens.length === 0) continue;
    const orFilter = tokens.map((token) => `name.ilike.%${token}%`).join(",");
    const { data, error } = await supabase
      .from("nextvo_supplier_products")
      .select("*")
      .or(orFilter)
      .limit(limitPerProduct * 3);
    if (error) continue;
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const id = String(row.id);
      if (candidateIds.has(id)) continue;
      candidateIds.add(id);
      candidateRows.push(row);
    }
  }

  let exact = 0;
  let strong = 0;
  let possible = 0;
  const matchRows: Array<Record<string, unknown>> = [];
  const now = new Date().toISOString();

  for (const product of researchProducts) {
    for (const row of candidateRows) {
      const supplierProduct = rowToProduct(row);
      if (!supplierProduct) continue;
      supplierProduct.supplierKey = String(row.supplier_id ?? "");
      const result = classifyMatch(product, supplierProduct);
      if (result.matchClass === "none") continue;
      if (result.matchClass === "exact") exact += 1;
      else if (result.matchClass === "strong") strong += 1;
      else possible += 1;
      matchRows.push({
        research_id: options.researchId,
        research_product_key: product.key,
        supplier_product_id: row.id,
        match_class: result.matchClass as MatchClass,
        confidence: Math.round(result.confidence * 100) / 100,
        evidence: result.evidence,
        last_checked_at: now,
      });
    }
  }

  if (matchRows.length) {
    // Replace this research row's matches: a re-run must not accumulate stale pairs.
    await supabase.from("nextvo_product_matches").delete().eq("research_id", options.researchId);
    const { error } = await supabase.from("nextvo_product_matches").insert(matchRows);
    if (error)
      return {
        ok: false,
        matched: 0,
        exact,
        strong,
        possible,
        candidatesConsidered: candidateRows.length,
        researchProducts: researchProducts.length,
        error: error.message,
      };
  }

  return {
    ok: true,
    matched: matchRows.length,
    exact,
    strong,
    possible,
    candidatesConsidered: candidateRows.length,
    researchProducts: researchProducts.length,
  };
}

// -------------------------------------------------------------------------------------
// Import candidates
// -------------------------------------------------------------------------------------

export type ImportCandidate = {
  id: string;
  status: string;
  product: Record<string, unknown>;
  supplier: Record<string, unknown>;
  research: Record<string, unknown> | null;
  estimate: Record<string, unknown> | null;
  created_at: string;
};

/**
 * Builds the estimate block for a candidate.
 *
 * The selling price is only produced when it can be derived from the supplier price
 * and a rate the owner configured. Otherwise the block records *why* no estimate was
 * made — "not enough data" is a legitimate answer and a fabricated one is not.
 */
export function buildEstimate(options: {
  supplierPrice: number | null;
  supplierCurrency: string;
  targetMarginPct?: number;
  fxRates?: Record<string, number>;
  notes?: string[];
}): Record<string, unknown> {
  const targetMargin = Math.min(Math.max(options.targetMarginPct ?? 40, 0), 300);
  const base = comparePrices({
    supplierPrice: options.supplierPrice,
    supplierCurrency: options.supplierCurrency,
    marketPrice: 1,
    marketCurrency: options.supplierCurrency,
    fxRates: options.fxRates,
  });

  if (options.supplierPrice === null) {
    return {
      estimated_selling_price_ngn: null,
      reason: "The supplier price is missing, so no selling price can be estimated.",
    };
  }
  if (!base.comparable && /exchange rate/i.test(base.reason ?? "")) {
    return {
      estimated_selling_price_ngn: null,
      reason: base.reason ?? "No exchange rate is configured for this currency.",
      supplier_price: options.supplierPrice,
      supplier_currency: options.supplierCurrency,
    };
  }

  const supplierNgN =
    options.supplierCurrency.toUpperCase() === "NGN"
      ? options.supplierPrice
      : (() => {
          const rate = options.fxRates?.[options.supplierCurrency.toUpperCase()];
          return typeof rate === "number" && rate > 0 ? options.supplierPrice * rate : null;
        })();

  if (supplierNgN === null) {
    return {
      estimated_selling_price_ngn: null,
      reason: `No owner-configured exchange rate for ${options.supplierCurrency.toUpperCase()}.`,
      supplier_price: options.supplierPrice,
      supplier_currency: options.supplierCurrency,
    };
  }

  const raw = supplierNgN * (1 + targetMargin / 100);
  const rounded = Math.ceil(raw / 100) * 100;

  return {
    estimated_selling_price_ngn: Math.round(rounded),
    supplier_cost_ngn: Math.round(supplierNgN * 100) / 100,
    target_margin_pct: targetMargin,
    gross_margin_ngn: Math.round((rounded - supplierNgN) * 100) / 100,
    assumptions: [
      `Supplier cost converted to NGN${options.supplierCurrency.toUpperCase() === "NGN" ? "" : " at the owner-configured rate"}.`,
      `Target markup of ${targetMargin}% over supplier cost, rounded up to the nearest ₦100.`,
      "Excludes shipping, duties, payment fees, returns and packaging.",
      ...(options.notes ?? []),
    ],
    evidence: "estimate",
  };
}

/**
 * Queues a candidate for the owner's review. Idempotent per source product: asking
 * twice updates the pending row instead of creating a second one.
 */
export async function prepareImportCandidate(options: {
  supabase: SupabaseClient;
  candidateKey: string;
  product: Record<string, unknown>;
  supplier: Record<string, unknown>;
  research?: Record<string, unknown> | null;
  estimate?: Record<string, unknown> | null;
  sourceProductId?: string | null;
}): Promise<{ ok: boolean; candidate?: ImportCandidate; error?: string }> {
  const { supabase } = options;
  const now = new Date().toISOString();

  const { data: existing, error: readError } = await supabase
    .from("nextvo_product_import_reviews")
    .select("id,status")
    .eq("candidate_key", options.candidateKey)
    .eq("status", "pending")
    .maybeSingle();
  if (readError) return { ok: false, error: readError.message };

  if (existing) {
    const { data, error } = await supabase
      .from("nextvo_product_import_reviews")
      .update({
        product: options.product,
        supplier: options.supplier,
        research: options.research ?? null,
        estimate: options.estimate ?? null,
        source_product_id: options.sourceProductId ?? null,
      })
      .eq("id", (existing as { id: string }).id)
      .select("id,status,product,supplier,research,estimate,created_at")
      .single();
    if (error) return { ok: false, error: error.message };
    return { ok: true, candidate: data as ImportCandidate };
  }

  const { data, error } = await supabase
    .from("nextvo_product_import_reviews")
    .insert({
      candidate_key: options.candidateKey,
      status: "pending",
      product: options.product,
      supplier: options.supplier,
      research: options.research ?? null,
      estimate: options.estimate ?? null,
      source_product_id: options.sourceProductId ?? null,
    })
    .select("id,status,product,supplier,research,estimate,created_at")
    .single();
  if (error) return { ok: false, error: error.message };
  return { ok: true, candidate: data as ImportCandidate, ...{ created_at: now } };
}
