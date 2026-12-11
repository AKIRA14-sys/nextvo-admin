/**
 * New Zenitsu tools — supplier intelligence.
 *
 * Follows the existing tool contract exactly: every tool returns a `ToolResult`, sets
 * `data_available` honestly, and stamps `read_at`. There is no tool here that publishes a
 * product, spends money, or places an order — import candidates are proposals for review,
 * and purchases remain approval-only.
 *
 * Web research (Tavily) and supplier crawling are separate tools. The model is told the
 * difference in their descriptions so it can choose correctly, including when to use both.
 */

import { searchTavily } from "@/lib/server/tavily";
import {
  matchResearchToSuppliers,
  runSupplierDiscovery,
  type ResearchFinding,
} from "@/lib/server/suppliers/crawler";
import { listImportCandidates } from "@/lib/server/suppliers/import-candidates";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolResult } from "./tools";

const TZ = "Africa/Lagos";

function now(): Date {
  return new Date();
}

function base(tool: string): ToolResult {
  return { tool, data_available: false, read_at: now().toISOString() };
}

function success(tool: string, data: unknown): ToolResult {
  return { tool, data_available: true, read_at: now().toISOString(), data };
}

function fail(tool: string, note: string): ToolResult {
  return { ...base(tool), note };
}

// ---------------------------------------------------------------------------------------
// search_web_products — Tavily-backed product research
// ---------------------------------------------------------------------------------------

export type WebResearchArgs = {
  query: string;
  category?: string;
};

export async function toolSearchWebProducts(
  supabase: SupabaseClient,
  adminId: string,
  args: WebResearchArgs,
): Promise<ToolResult> {
  const query = args.query?.trim();
  if (!query) return fail("search_web_products", "A search query is required.");

  const outcome = await searchTavily({
    query,
    intent: "product_discovery",
    maxResults: 8,
  });

  if (!outcome.ok) return fail("search_web_products", outcome.message);

  // Every finding carries the evidence type its snippet supports. A trend stays a trend.
  const findings = outcome.results.map((result) => ({
    title: result.title,
    url: result.url,
    snippet: result.snippet,
  }));

  // Persisted so a later supplier search can reference this research by id.
  const { data, error } = await supabase
    .from("nextvo_product_research")
    .insert({
      admin_id: adminId,
      query,
      category: args.category ?? null,
      findings: JSON.stringify(findings),
      source_urls: JSON.stringify(outcome.results.map((result) => result.url)),
    })
    .select("id")
    .single();

  if (error || !data) {
    return fail("search_web_products", `Research could not be saved: ${error?.message ?? "unknown error"}`);
  }

  return success("search_web_products", {
    researchId: (data as { id: string }).id,
    query: outcome.query,
    searchedAt: outcome.searchedAt,
    latencyMs: outcome.latencyMs,
    results: findings,
    evidence_note:
      "Results are web research, not supplier listings and not verified sales. Each snippet shows only what its source claims.",
  });
}

// ---------------------------------------------------------------------------------------
// discover_supplier_products — crawl authorised supplier sources
// ---------------------------------------------------------------------------------------

export type DiscoveryArgs = {
  query?: string;
  category?: string;
  source?: "ebizan" | "international" | "all";
};

export async function toolDiscoverSupplierProducts(
  supabase: SupabaseClient,
  args: DiscoveryArgs,
): Promise<ToolResult> {
  const result = await runSupplierDiscovery(supabase, args);
  if (!result.ok && result.recordsDiscovered === 0) {
    return fail("discover_supplier_products", result.errors.join("; ") || result.note || "Discovery found nothing.");
  }
  return success("discover_supplier_products", {
    runId: result.runId,
    recordsDiscovered: result.recordsDiscovered,
    recordsCreated: result.recordsCreated,
    recordsUpdated: result.recordsUpdated,
    errors: result.errors,
    ...(result.note ? { note: result.note } : {}),
  });
}

// ---------------------------------------------------------------------------------------
// match_researched_products — link research findings to stored supplier products
// ---------------------------------------------------------------------------------------

export type MatchArgs = {
  researchId: string;
  findings: ResearchFinding[];
};

export async function toolMatchResearchedProducts(
  supabase: SupabaseClient,
  args: MatchArgs,
): Promise<ToolResult> {
  if (!args.researchId || !Array.isArray(args.findings) || args.findings.length === 0) {
    return fail("match_researched_products", "A research id and at least one finding are required.");
  }

  const { matches, stored } = await matchResearchToSuppliers(supabase, args.researchId, args.findings);
  return success("match_researched_products", {
    researchId: args.researchId,
    matched: matches.length,
    storedMatches: stored,
    matches,
    evidence_note:
      "Matches are textual (name, brand, model, description). Image similarity is never used as match evidence.",
  });
}

// ---------------------------------------------------------------------------------------
// prepare_product_import — create a pending review candidate
// ---------------------------------------------------------------------------------------

export type PrepareImportArgs = {
  supplierProductId: string;
  researchId?: string;
};

export async function toolPrepareProductImport(
  supabase: SupabaseClient,
  adminId: string,
  args: PrepareImportArgs,
): Promise<ToolResult> {
  if (!args.supplierProductId) {
    return fail("prepare_product_import", "A supplier product id is required.");
  }

  const { data: product, error } = await supabase
    .from("nextvo_supplier_products")
    .select(
      "id, name, description, category, price, currency, images, source_url, variants, stock, moq, shipping, last_discovered_at, supplier:nextvo_suppliers(id, name, location, country, website_url)",
    )
    .eq("id", args.supplierProductId)
    .maybeSingle();

  if (error || !product) {
    return fail("prepare_product_import", "That supplier product could not be read.");
  }

  const row = product as {
    id: string;
    name: string;
    description: string | null;
    category: string | null;
    price: number | null;
    currency: string;
    images: unknown;
    source_url: string;
    variants: unknown;
    stock: unknown;
    moq: unknown;
    shipping: unknown;
    last_discovered_at: string;
    supplier: { id: string; name: string; location: string | null; country: string | null; website_url: string | null } | null;
  };

  // No selling-price estimate is invented here: margin maths needs a cost basis the owner
  // supplies or approves, so the candidate records the gap explicitly.
  const { createImportCandidate } = await import("@/lib/server/suppliers/import-candidates");
  const result = await createImportCandidate(supabase, {
    adminId,
    supplierProductId: row.id,
    researchId: args.researchId ?? null,
    product: {
      name: row.name,
      description: row.description,
      images: Array.isArray(row.images) ? (row.images as string[]).map((url) => ({ url, source: "supplier listing" })) : [],
      category: row.category,
      variants: Array.isArray(row.variants) ? (row.variants as Array<Record<string, unknown>>) : [],
    },
    supplier: {
      name: row.supplier?.name ?? "Unknown supplier",
      url: row.supplier?.website_url ?? row.source_url,
      country: row.supplier?.country ?? null,
      location: row.supplier?.location ?? null,
    },
    pricing: {
      supplierPrice: row.price,
      currency: row.currency,
      estimatedSellingPriceNgn: null,
      estimatedGrossMargin: null,
      assumptions: [
        "Selling price and margin are not estimated automatically. Provide a cost basis (supplier price, shipping, fees) during review to compute them.",
      ],
      stock: (row.stock as Record<string, unknown>) ?? {},
      moq: (row.moq as Record<string, unknown>) ?? {},
      shipping: (row.shipping as Record<string, unknown>) ?? {},
    },
    source: {
      sourceUrl: row.source_url,
      supplierPlatform: "stored supplier database",
      researchedAt: null,
      discoveredAt: row.last_discovered_at,
    },
  });

  if (!result.ok) return fail("prepare_product_import", result.message);

  return success("prepare_product_import", {
    candidateId: result.candidateId,
    status: "pending_review",
    note: "A proposal was saved to the import review queue. Nothing was published, priced or purchased.",
  });
}

// ---------------------------------------------------------------------------------------
// get_product_import_reviews — read the review queue
// ---------------------------------------------------------------------------------------

export async function toolGetProductImportReviews(
  supabase: SupabaseClient,
  adminId: string,
  args: { status?: "pending_review" | "approved" | "rejected" | "all" },
): Promise<ToolResult> {
  const rows = await listImportCandidates(supabase, adminId, args.status ?? "pending_review");
  return success("get_product_import_reviews", { count: rows.length, candidates: rows });
}

// ---------------------------------------------------------------------------------------
// get_crawler_status — recent crawler runs
// ---------------------------------------------------------------------------------------

export async function toolGetCrawlerStatus(supabase: SupabaseClient): Promise<ToolResult> {
  const { data, error } = await supabase
    .from("nextvo_crawler_runs")
    .select("id, source, request, status, records_discovered, records_updated, errors, started_at, completed_at")
    .order("started_at", { ascending: false })
    .limit(10);

  if (error) return fail("get_crawler_status", "Could not read crawler runs.");
  return success("get_crawler_status", { runs: data ?? [] });
}
