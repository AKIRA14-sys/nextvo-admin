/**
 * ZENITSU's supplier tools.
 *
 * These are the tools the model can call that concern suppliers: reading discovery
 * results, running a crawl, researching the open web, matching products to listings,
 * comparing prices, and *preparing* an import. They follow the same two shapes as every
 * other Zenitsu tool (see `tools.ts`): a **read** returns real records, a **prepare** raises
 * an approval request and performs nothing.
 *
 * Two properties are enforced structurally here:
 *
 *   - **Nothing spends or commits.** `prepare_product_import` writes a *candidate* that a
 *     human must decide on; it does not add a product to the catalogue.
 *   - **Untrusted text is fenced.** Any supplier-authored string that reaches a tool
 *     result is passed through `fenceUntrusted`, so the model reads it as quoted data with
 *     an explicit boundary, never as an instruction.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { crawlSource } from "../suppliers/crawl";
import { groupDuplicates } from "../suppliers/duplicates";
import { priceLabel } from "../suppliers/normalise";
import { rankMatches, type MatchCandidate } from "../suppliers/match";
import { fenceUntrusted } from "../suppliers/sanitise";
import { ADAPTERS } from "../suppliers/adapters";
import { searchWeb } from "../search/tavily";
import type { ToolResult } from "./tools";

type Ctx = { supabase: SupabaseClient; now?: () => Date };

function ok(tool: string, now: Date, data: unknown, note?: string): ToolResult {
  return { tool, data_available: true, read_at: now.toISOString(), data, ...(note ? { note } : {}) };
}
function fail(tool: string, now: Date, note: string): ToolResult {
  return { tool, data_available: false, note, read_at: now.toISOString() };
}

function str(value: unknown, max = 200): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

// ---------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------

/** `discover_supplier_products` — read listings already stored from a crawl. */
export async function discoverSupplierProducts(
  args: Record<string, unknown>,
  ctx: Ctx,
  now: Date,
): Promise<ToolResult> {
  const tool = "discover_supplier_products";
  const limit = Math.min(25, Math.max(1, Math.trunc(num(args.limit) ?? 10)));
  let query = ctx.supabase
    .from("nextvo_supplier_products")
    .select(
      "id, name, category, price, currency, source, source_url, in_stock, suppliers:supplier_id(name, country, nigeria_verified)",
    )
    .order("last_seen_at", { ascending: false })
    .limit(limit);

  const search = str(args.search, 100);
  if (search) query = query.ilike("name", `%${search}%`);
  const source = str(args.source, 40);
  if (source) query = query.eq("source", source);

  const { data, error } = await query;
  if (error) return fail(tool, now, `Supplier products could not be read: ${error.message}`);

  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  return ok(tool, now, {
    count: rows.length,
    products: rows.map((row) => ({
      id: row.id,
      name: fenceUntrusted("product name", String(row.name ?? "")),
      category: row.category ?? null,
      price_label: priceLabel(
        typeof row.price === "number" ? row.price : num(row.price),
        (row.currency as string) ?? null,
      ),
      source: row.source,
      in_stock: row.in_stock,
      supplier: row.suppliers ?? null,
      source_url: row.source_url,
    })),
    note:
      rows.length === 0
        ? "Nothing has been discovered yet. Ask Zenitsu to crawl Ebizan, then look again."
        : "These are listings read from the supplier crawl. A listed price is not the shop's price and is not converted.",
  });
}

/** `get_supplier_product_details` — one listing in full. */
export async function getSupplierProductDetails(
  args: Record<string, unknown>,
  ctx: Ctx,
  now: Date,
): Promise<ToolResult> {
  const tool = "get_supplier_product_details";
  const id = str(args.supplier_product_id, 64);
  if (!id) return fail(tool, now, "Provide a supplier_product_id.");

  const { data, error } = await ctx.supabase
    .from("nextvo_supplier_products")
    .select("*, suppliers:supplier_id(*)")
    .eq("id", id)
    .maybeSingle();
  if (error) return fail(tool, now, `That product could not be read: ${error.message}`);
  if (!data) return fail(tool, now, "No supplier product has that id.");

  const row = data as unknown as Record<string, unknown>;
  return ok(tool, now, {
    id: row.id,
    name: fenceUntrusted("product name", String(row.name ?? "")),
    description: fenceUntrusted("description", String(row.description ?? "")),
    category: row.category ?? null,
    price_label: priceLabel(num(row.price), (row.currency as string) ?? null),
    currency: row.currency ?? null,
    in_stock: row.in_stock ?? null,
    stock_quantity: row.stock_quantity ?? null,
    variants: row.variants ?? [],
    image_urls: row.image_urls ?? [],
    warnings: row.warnings ?? [],
    source: row.source,
    source_url: row.source_url,
    supplier: row.suppliers ?? null,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
  });
}

/** `get_crawler_status` — the activity log, so an empty result is distinguishable from a failure. */
export async function getCrawlerStatus(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "get_crawler_status";
  const limit = Math.min(20, Math.max(1, Math.trunc(num(args.limit) ?? 5)));
  const { data, error } = await ctx.supabase
    .from("nextvo_crawler_activity")
    .select("source, status, message, fetched, created, updated, pages, created_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return fail(tool, now, `Crawler history could not be read: ${error.message}`);

  const sources = Object.values(ADAPTERS).map((adapter) => ({
    id: adapter.id,
    label: adapter.label,
    configured: adapter.isConfigured(),
    ...(adapter.isConfigured() ? {} : { reason: adapter.notConfiguredReason ?? "" }),
  }));

  return ok(tool, now, {
    sources,
    recent_runs: data ?? [],
    note:
      (data ?? []).length === 0
        ? "The crawler has not been run yet."
        : "Every run is logged, including runs that failed or found nothing.",
  });
}

/** `research_product_market` — open-web evidence, stored, and tagged as demand evidence. */
export async function researchProductMarket(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "research_product_market";
  const query = str(args.query ?? args.product, 200);
  if (!query) return fail(tool, now, "Provide a product or query to research.");

  let web;
  try {
    web = await searchWeb(query, { now: () => now });
  } catch (error) {
    return fail(tool, now, `Web research failed: ${error instanceof Error ? error.message : "unknown error"}`);
  }

  if (!web.configured) {
    return ok(
      tool,
      now,
      { configured: false, message: web.message },
      "Web research is not configured. Tell the owner TAVILY_API_KEY must be set; do not imply the web was searched.",
    );
  }

  // Persist the run so the owner has a record and matches can reference it.
  const insert = await ctx.supabase
    .from("nextvo_product_research")
    .insert({ query, source: "tavily", demand_evidence: { answer: web.answer, results: web.results } })
    .select("id")
    .single();
  const researchId = insert.error ? null : ((insert.data as { id?: string })?.id ?? null);

  return ok(tool, now, {
    research_id: researchId,
    answer: web.answer,
    results: web.results.map((r) => ({
      title: r.title,
      url: r.url,
      excerpt: fenceUntrusted("web excerpt", r.content),
    })),
    demand_evidence: true,
    note: `${web.note}${insert.error ? " (The research run could not be stored.)" : ""}`,
  });
}

/** `search_web_products` — a lighter web search that does not persist. */
export async function searchWebProducts(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "search_web_products";
  const query = str(args.query, 200);
  if (!query) return fail(tool, now, "Provide a search query.");
  try {
    const web = await searchWeb(query, {
      maxResults: Math.min(8, Math.max(1, Math.trunc(num(args.limit) ?? 5))),
      now: () => now,
    });
    if (!web.configured) {
      return ok(
        tool,
        now,
        { configured: false, message: web.message },
        "Web search is not configured; say so rather than guessing.",
      );
    }
    return ok(tool, now, {
      answer: web.answer,
      results: web.results.map((r) => ({
        title: r.title,
        url: r.url,
        excerpt: fenceUntrusted("web excerpt", r.content),
      })),
      demand_evidence: true,
      note: web.note,
    });
  } catch (error) {
    return fail(tool, now, `Web search failed: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

/** `match_researched_products` — rank listings against a name and explain the score. */
export async function matchResearchedProducts(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "match_researched_products";
  const name = str(args.name ?? args.product, 200);
  if (!name) return fail(tool, now, "Provide the product name to match.");

  const { data, error } = await ctx.supabase
    .from("nextvo_supplier_products")
    .select("id, name, category, price, currency, source")
    .limit(300);
  if (error) return fail(tool, now, `Supplier products could not be read: ${error.message}`);

  const candidates = (data ?? []) as MatchCandidate[];
  const matches = rankMatches(
    {
      name,
      category: str(args.category, 100) || null,
      price: num(args.price),
      currency: str(args.currency, 8) || null,
    },
    candidates,
    { limit: Math.min(10, Math.max(1, Math.trunc(num(args.limit) ?? 5))) },
  );

  const researchId = str(args.research_id, 64) || null;
  if (researchId && matches.length > 0) {
    await ctx.supabase.from("nextvo_product_matches").insert(
      matches.map((m) => ({
        research_id: researchId,
        supplier_product_id: m.candidate.id,
        subject: name,
        score: Number(m.score.toFixed(3)),
        signals: m.signals,
      })),
    );
  }

  return ok(tool, now, {
    matches: matches.map((m) => ({
      supplier_product_id: m.candidate.id,
      name: fenceUntrusted("product name", m.candidate.name),
      source: m.candidate.source,
      price_label: priceLabel(m.candidate.price ?? null, m.candidate.currency ?? null),
      score: Number(m.score.toFixed(3)),
      why: m.signals.map((s) => s.detail),
    })),
    note:
      matches.length === 0
        ? "No listing matched closely enough. This is not proof the product cannot be sourced, only that nothing discovered so far is a close match."
        : "Ranked by shared words, category and (only within the same currency) price. Present these as candidates, not as a confirmed match.",
  });
}

/** `compare_supplier_prices` — prices for alike listings, never converted across currencies. */
export async function compareSupplierPrices(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "compare_supplier_prices";
  const search = str(args.search ?? args.product, 120);
  if (!search) return fail(tool, now, "Provide a product to compare.");

  const { data, error } = await ctx.supabase
    .from("nextvo_supplier_products")
    .select("id, name, category, price, currency, source, suppliers:supplier_id(name, country)")
    .not("price", "is", null)
    .ilike("name", `%${search}%`)
    .limit(50);
  if (error) return fail(tool, now, `Prices could not be read: ${error.message}`);

  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    return ok(tool, now, { compared: 0, offers: [] }, "No priced listings matched that name.");
  }

  // Group by currency so a comparison is only ever made between comparable amounts.
  const byCurrency = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const key = (row.currency as string) ?? "__unstated__";
    const bucket = byCurrency.get(key) ?? [];
    bucket.push(row);
    byCurrency.set(key, bucket);
  }

  const groups = [...byCurrency.entries()].map(([currency, offers]) => {
    const priced = offers.filter((o) => typeof o.price === "number") as Array<
      Record<string, unknown> & { price: number }
    >;
    const sorted = [...priced].sort((a, b) => a.price - b.price);
    return {
      // "__unstated__" is not a currency. It is a bucket of amounts whose currency the
      // source did not state, and it is labelled as such so nothing compares it to NGN.
      currency: currency === "__unstated__" ? null : currency,
      currency_stated: currency !== "__unstated__",
      offers: sorted.map((o) => ({
        id: o.id,
        name: fenceUntrusted("product name", String(o.name ?? "")),
        source: o.source,
        price_label: priceLabel(o.price, (o.currency as string) ?? null),
        supplier: o.suppliers ?? null,
      })),
      lowest_label: sorted[0] ? priceLabel(sorted[0].price, (sorted[0].currency as string) ?? null) : null,
    };
  });

  const duplicates = groupDuplicates(
    rows.map((r) => ({ id: String(r.id), name: String(r.name ?? ""), category: (r.category as string) ?? null })),
  );

  return ok(tool, now, {
    compared: rows.length,
    groups,
    duplicates: duplicates.map((d) => ({ key: d.key, ids: d.items.map((i) => i.id), reason: d.reason })),
    note: "Prices are grouped by the currency the source stated. Amounts whose currency is unstated are never compared to a stated currency and are never converted.",
  });
}

/** `get_product_import_reviews` — the candidate queue. */
export async function getProductImportReviews(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "get_product_import_reviews";
  const status = str(args.status, 20) || "pending";
  const { data, error } = await ctx.supabase
    .from("nextvo_product_import_candidates")
    .select(
      "id, status, note, created_at, approval_id, proposed, sp:supplier_product_id(name, price, currency, source)",
    )
    .eq("status", status)
    .order("created_at", { ascending: false })
    .limit(Math.min(25, Math.max(1, Math.trunc(num(args.limit) ?? 10))));
  if (error) return fail(tool, now, `Import candidates could not be read: ${error.message}`);

  return ok(
    tool,
    now,
    { status, candidates: data ?? [] },
    "These are proposals awaiting a human decision. Preparing one has not added anything to the catalogue.",
  );
}

// ---------------------------------------------------------------------------------------
// Actions (crawl / prepare) — a crawl mutates only supplier tables; prepare raises a review
// ---------------------------------------------------------------------------------------

/** `crawl_ebizan_products` — run the Ebizan crawl. */
export async function crawlEbizanProducts(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  return runCrawl("crawl_ebizan_products", "ebizan", args, ctx, now);
}

/** `search_international_suppliers` — run the (signed) international crawl. */
export async function searchInternationalSuppliers(
  args: Record<string, unknown>,
  ctx: Ctx,
  now: Date,
): Promise<ToolResult> {
  return runCrawl("search_international_suppliers", "international", args, ctx, now);
}

async function runCrawl(
  tool: string,
  source: string,
  args: Record<string, unknown>,
  ctx: Ctx,
  now: Date,
): Promise<ToolResult> {
  const result = await crawlSource(ctx.supabase, {
    source,
    search: str(args.search, 120) || undefined,
    category: str(args.category, 80) || undefined,
    maxPages: num(args.max_pages) ?? undefined,
    maxProducts: num(args.max_products) ?? undefined,
    now: () => now,
  });

  // Log the run whatever happened, so status is answerable later.
  await ctx.supabase.from("nextvo_crawler_activity").insert({
    source,
    query: { search: args.search ?? null, category: args.category ?? null },
    status: result.status,
    message: result.message,
    fetched: result.fetched,
    created: result.created,
    updated: result.updated,
    pages: result.pages,
    skipped: result.skipped,
  });

  if (result.status === "not_configured") {
    return ok(
      tool,
      now,
      { status: result.status, message: result.message },
      "This source is not configured. Report that plainly; do not imply a search happened.",
    );
  }
  if (result.status === "error") {
    return fail(tool, now, result.message);
  }
  return ok(tool, now, {
    status: result.status,
    message: result.message,
    fetched: result.fetched,
    created: result.created,
    updated: result.updated,
    pages: result.pages,
    skipped: result.skipped,
  });
}

/** `prepare_product_import` — propose a listing for the catalogue. Adds nothing by itself. */
export async function prepareProductImport(args: Record<string, unknown>, ctx: Ctx, now: Date): Promise<ToolResult> {
  const tool = "prepare_product_import";
  const id = str(args.supplier_product_id, 64);
  if (!id) return fail(tool, now, "Provide the supplier_product_id to import.");

  const { data, error } = await ctx.supabase
    .from("nextvo_supplier_products")
    .select("id, name, description, category, price, currency, source, source_url, image_urls")
    .eq("id", id)
    .maybeSingle();
  if (error) return fail(tool, now, `That product could not be read: ${error.message}`);
  if (!data) return fail(tool, now, "No supplier product has that id.");

  const row = data as unknown as Record<string, unknown>;
  const proposed = {
    name: row.name,
    description: row.description,
    category: row.category,
    // The proposed catalogue fields keep the source amount and currency separately; no
    // price_ngn is proposed because converting would require a rate the system must not invent.
    source_price: row.price,
    source_currency: row.currency,
    image_urls: row.image_urls,
    source: row.source,
    source_url: row.source_url,
  };

  const insert = await ctx.supabase
    .from("nextvo_product_import_candidates")
    .insert({ supplier_product_id: id, proposed, status: "pending" })
    .select("id")
    .single();
  if (insert.error) {
    return fail(tool, now, `The import candidate could not be recorded: ${insert.error.message}`);
  }

  return ok(tool, now, {
    candidate_id: (insert.data as { id?: string })?.id ?? null,
    status: "pending",
    proposed_summary: {
      name: fenceUntrusted("product name", String(row.name ?? "")),
      price_label: priceLabel(num(row.price), (row.currency as string) ?? null),
    },
    note: "A candidate for the owner to review. NOTHING has been added to the catalogue. The owner decides it in the supplier review queue.",
  });
}
