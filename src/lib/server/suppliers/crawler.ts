/**
 * The supplier discovery service.
 *
 * Owns the parts that must be trustworthy when untrusted adapters return untrusted data:
 * run bookkeeping, validation of everything an adapter produced, persistence through the
 * service-role write path, and duplicate-aware updates. The adapter says what it saw; this
 * service decides what is worth storing.
 *
 * Deliberately not a web-search implementation: Tavily finds evidence on the wider web;
 * this stores structured listings from configured supplier sources.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createRobotsChecker,
  resolveAdapters,
  type SupplierAdapter,
  type SupplierProductDraft,
} from "./adapters";

export type CrawlerRunResult = {
  ok: boolean;
  runId: string | null;
  source: string;
  recordsDiscovered: number;
  recordsCreated: number;
  recordsUpdated: number;
  errors: string[];
  note?: string;
};

/** Rate limit: one crawl per source per window, enforced in-process per deployment. */
const MIN_INTERVAL_MS = 60_000;
const lastRunAt = new Map<string, number>();

export type DiscoveryRequest = {
  query?: string;
  category?: string;
  source?: "ebizan" | "international" | "all";
  maxResults?: number;
};

const MAX_RESULTS_PER_RUN = 20;

function validateDraft(draft: SupplierProductDraft): string | null {
  if (!draft.product.name?.trim()) return "product has no name";
  if (!/^https?:\/\//.test(draft.product.sourceUrl)) return "product source URL is not absolute";
  if (draft.product.price !== null && draft.product.price !== undefined && draft.product.price < 0) {
    return "price is negative";
  }
  if (!/^[A-Z]{3}$/.test(draft.product.currency)) return "currency is not a 3-letter code";
  return null;
}

/**
 * Runs discovery across the eligible adapters and persists what passes validation.
 *
 * Every adapter failure is recorded, never swallowed: an admin inspecting a run must be
 * able to see which source failed and why.
 */
export async function runSupplierDiscovery(
  supabase: SupabaseClient,
  request: DiscoveryRequest,
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    now?: () => Date;
  } = {},
): Promise<CrawlerRunResult> {
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const errors: string[] = [];

  const { adapters, internationalConfigured, note } = resolveAdapters(env);
  const selected = adapters.filter((adapter) => {
    if (request.source === "international") return adapter.id !== "ebizan";
    if (request.source === "ebizan") return adapter.id === "ebizan";
    return true;
  });

  if (selected.length === 0) {
    return {
      ok: false,
      runId: null,
      source: request.source ?? "all",
      recordsDiscovered: 0,
      recordsCreated: 0,
      recordsUpdated: 0,
      errors: ["No supplier source matches this request."],
      note,
    };
  }

  // Rate limit per source, so a chatty conversation cannot hammer a marketplace.
  const throttled = selected.filter((adapter) => {
    const previous = lastRunAt.get(adapter.id);
    if (previous !== undefined && now().getTime() - previous < MIN_INTERVAL_MS) {
      errors.push(`${adapter.id} was crawled less than a minute ago; skipped this run.`);
      return false;
    }
    return true;
  });
  if (throttled.length === 0) {
    return {
      ok: false,
      runId: null,
      source: request.source ?? "all",
      recordsDiscovered: 0,
      recordsCreated: 0,
      recordsUpdated: 0,
      errors,
      note,
    };
  }

  const runId = await startRun(supabase, describeRequest(request));
  let recordsCreated = 0;
  let recordsUpdated = 0;
  let recordsDiscovered = 0;
  const robotsAllowed = createRobotsChecker(fetchImpl);

  for (const adapter of throttled) {
    lastRunAt.set(adapter.id, now().getTime());

    let outcome: Awaited<ReturnType<SupplierAdapter["search"]>>;
    try {
      outcome = await adapter.search({
        query: request.query,
        category: request.category,
        maxResults: Math.min(request.maxResults ?? MAX_RESULTS_PER_RUN, MAX_RESULTS_PER_RUN),
        fetchImpl,
        now,
        robotsAllowed,
      });
    } catch (error) {
      errors.push(`${adapter.id} threw: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`);
      continue;
    }

    if (!outcome.ok) {
      errors.push(`${adapter.id}: ${outcome.message}`);
      continue;
    }

    for (const draft of outcome.products) {
      const invalid = validateDraft(draft);
      if (invalid) {
        errors.push(`${adapter.id} ${draft.product.externalKey}: rejected — ${invalid}`);
        continue;
      }
      recordsDiscovered += 1;

      const { data, error } = await supabase.rpc("nextvo_supplier_upsert_product", {
        p_source_platform: draft.supplier.sourcePlatform,
        p_supplier_external_key: draft.supplier.externalKey,
        p_supplier_name: draft.supplier.name,
        p_supplier_country: draft.supplier.country ?? null,
        p_supplier_location: draft.supplier.location ?? null,
        p_supplier_website: draft.supplier.website ?? null,
        p_product_external_key: draft.product.externalKey,
        p_name: draft.product.name,
        p_description: draft.product.description ?? null,
        p_category: draft.product.category ?? null,
        p_price: draft.product.price ?? null,
        p_currency: draft.product.currency,
        p_price_unit: draft.product.priceUnit ?? null,
        p_images: JSON.stringify(draft.product.images),
        p_source_url: draft.product.sourceUrl,
        p_variants: JSON.stringify(draft.product.variants),
        p_stock: JSON.stringify(draft.product.stock),
        p_moq: JSON.stringify(draft.product.moq),
        p_shipping: JSON.stringify(draft.product.shipping),
        p_availability: draft.product.availability,
        p_country_of_origin: draft.product.countryOfOrigin ?? null,
      });

      if (error) {
        errors.push(`${adapter.id} ${draft.product.externalKey}: store failed — ${error.message.slice(0, 200)}`);
        continue;
      }
      const stored = data as { created?: boolean } | null;
      if (stored?.created) recordsCreated += 1;
      else recordsUpdated += 1;
    }
  }

  const status = errors.length === 0 ? "completed" : recordsDiscovered > 0 ? "partial" : "failed";
  await finishRun(supabase, runId, status, recordsDiscovered, recordsCreated + recordsUpdated, errors);

  return {
    ok: recordsDiscovered > 0,
    runId,
    source: request.source ?? "all",
    recordsDiscovered,
    recordsCreated,
    recordsUpdated,
    errors,
    note: internationalConfigured ? undefined : note,
  };
}

function describeRequest(request: DiscoveryRequest): string {
  return JSON.stringify({
    query: request.query ?? null,
    category: request.category ?? null,
    source: request.source ?? "all",
  }).slice(0, 2000);
}

async function startRun(supabase: SupabaseClient, request: string): Promise<string | null> {
  const { data, error } = await supabase.rpc("nextvo_crawler_run_start", {
    p_source: "discovery",
    p_request: request,
  });
  if (error) return null;
  return (data as string | null) ?? null;
}

async function finishRun(
  supabase: SupabaseClient,
  runId: string | null,
  status: string,
  discovered: number,
  stored: number,
  errors: string[],
): Promise<void> {
  if (!runId) return;
  await supabase.rpc("nextvo_crawler_run_finish", {
    p_id: runId,
    p_status: status,
    p_discovered: discovered,
    p_updated: stored,
    p_errors: JSON.stringify(errors.slice(0, 50)),
  });
}

// ---------------------------------------------------------------------------------------
// Matching researched products against stored supplier products
// ---------------------------------------------------------------------------------------

export type MatchClassification = "exact" | "strong" | "possible" | "no_reliable_match";

export type ResearchFinding = {
  name: string;
  brand?: string;
  model?: string;
  specifications?: string[];
  description?: string;
  category?: string;
};

/** Tokenises and normalises for textual comparison; never uses image data. */
function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((token) => token.length > 1),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * Scores a research finding against a supplier product name/description.
 *
 * The threshold mapping is deliberately legible: exact requires near-identical naming
 * plus shared model or brand evidence; strong is high textual overlap; possible is a
 * weaker overlap. A visual match alone scores zero, because it is not evidence here.
 */
export function classifyMatch(
  finding: ResearchFinding,
  supplierName: string,
  supplierDescription: string | null,
): {
  confidence: number;
  classification: MatchClassification;
  evidence: Record<string, unknown>;
} {
  const nameScore = jaccard(tokens(finding.name), tokens(supplierName));
  const descScore = supplierDescription
    ? jaccard(tokens(finding.description ?? ""), tokens(supplierDescription))
    : 0;
  const brandScore = finding.brand
    ? supplierName.toLowerCase().includes(finding.brand.toLowerCase())
      ? 1
      : 0
    : 0;
  const modelScore = finding.model
    ? supplierName.toLowerCase().includes(finding.model.toLowerCase())
      ? 1
      : 0
    : 0;

  const confidence = Math.min(1, nameScore * 0.6 + descScore * 0.2 + brandScore * 0.1 + modelScore * 0.3);

  const classification: MatchClassification =
    nameScore >= 0.85 && (brandScore === 1 || modelScore === 1)
      ? "exact"
      : confidence >= 0.55
        ? "strong"
        : confidence >= 0.3
          ? "possible"
          : "no_reliable_match";

  return {
    confidence: Number(confidence.toFixed(3)),
    classification,
    evidence: {
      nameScore: Number(nameScore.toFixed(3)),
      descriptionScore: Number(descScore.toFixed(3)),
      brandScore,
      modelScore,
    },
  };
}

export type StoredSupplierProduct = {
  id: string;
  name: string;
  description: string | null;
  price: number | null;
  currency: string;
  source_url: string;
  supplier_name: string;
};

/**
 * Persists matches for one research run's findings against stored supplier products.
 *
 * Only `strong` and better matches are persisted; `possible` rows are returned for
 * display but not stored, so the matches table stays a list of relationships someone
 * acted on rather than every fuzzy pair.
 */
export async function matchResearchToSuppliers(
  supabase: SupabaseClient,
  researchId: string,
  findings: ResearchFinding[],
): Promise<{
  matches: Array<{
    finding: string;
    productId: string;
    classification: MatchClassification;
    confidence: number;
    evidence: Record<string, unknown>;
  }>;
  stored: number;
}> {
  const { data: products, error } = await supabase
    .from("nextvo_supplier_products")
    .select("id, name, description, price, currency, source_url, supplier:nextvo_suppliers(name)")
    .limit(500);

  if (error || !products) {
    return { matches: [], stored: 0 };
  }

  const rows = products as unknown as Array<StoredSupplierProduct & { supplier: { name: string } | null }>;
  const matches: Array<{
    finding: string;
    productId: string;
    classification: MatchClassification;
    confidence: number;
    evidence: Record<string, unknown>;
  }> = [];

  for (const finding of findings) {
    for (const product of rows) {
      const scored = classifyMatch(finding, product.name, product.description);
      if (scored.classification === "no_reliable_match") continue;

      matches.push({
        finding: finding.name,
        productId: product.id,
        classification: scored.classification,
        confidence: scored.confidence,
        evidence: {
          ...scored.evidence,
          supplier: product.supplier?.name ?? null,
          sourceUrl: product.source_url,
        },
      });

      if (scored.classification === "exact" || scored.classification === "strong") {
        await supabase.from("nextvo_product_matches").upsert(
          {
            research_id: researchId,
            research_finding: { name: finding.name },
            supplier_product_id: product.id,
            match_confidence: scored.confidence,
            classification: scored.classification,
            evidence: scored.evidence,
            last_checked_at: new Date().toISOString(),
          },
          { onConflict: "research_id,supplier_product_id" },
        );
      }
    }
  }

  const stored = matches.filter(
    (match) => match.classification === "exact" || match.classification === "strong",
  ).length;
  return { matches, stored };
}
