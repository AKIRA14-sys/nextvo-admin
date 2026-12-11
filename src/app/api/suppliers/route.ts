import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { crawlSource } from "@/lib/server/suppliers/crawl";
import { ADAPTERS } from "@/lib/server/suppliers/adapters";
import { priceLabel } from "@/lib/server/suppliers/normalise";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Supplier discovery — the admin surface behind ZENITSU's supplier tools.
 *
 * This route is a *view* over the same tables the tools write to. It exists so the owner
 * can browse discovered listings, see which sources are configured and what each crawl
 * run did, and decide import candidates — without opening the assistant. The crawl a
 * button triggers here is the same `crawlSource` the tool calls.
 *
 * Admin-only via the shared guard, and reads run through the admin's own session, so the
 * database's `nextvo_is_admin()` policy applies here exactly as it does in chat.
 */

function mapProduct(row: Record<string, unknown>) {
  const supplier = row.suppliers as { name?: string; country?: string; nigeria_verified?: boolean } | null;
  const price = typeof row.price === "number" ? row.price : row.price === null ? null : Number(row.price);
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    price,
    currency: row.currency,
    price_label: priceLabel(price, (row.currency as string) ?? null),
    in_stock: row.in_stock,
    source: row.source,
    source_url: row.source_url,
    images: row.image_urls,
    supplier: supplier
      ? { name: supplier.name, country: supplier.country, nigeria_verified: supplier.nigeria_verified }
      : null,
    last_seen_at: row.last_seen_at,
  };
}

/** GET — sources, discovered products, import candidates and recent crawl runs. */
export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;
  const supabase = context.supabase;

  const sources = Object.values(ADAPTERS).map((adapter) => ({
    id: adapter.id,
    label: adapter.label,
    configured: adapter.isConfigured(),
    reason: adapter.isConfigured() ? null : (adapter.notConfiguredReason ?? ""),
  }));

  const [products, candidates, activity, suppliers] = await Promise.all([
    supabase
      .from("nextvo_supplier_products")
      .select(
        "id, name, category, price, currency, in_stock, source, source_url, image_urls, last_seen_at, suppliers:supplier_id(name, country, nigeria_verified)",
      )
      .order("last_seen_at", { ascending: false })
      .limit(60),
    supabase
      .from("nextvo_product_import_candidates")
      .select(
        "id, status, note, created_at, approval_id, proposed, sp:supplier_product_id(name, price, currency, source)",
      )
      .order("created_at", { ascending: false })
      .limit(40),
    supabase
      .from("nextvo_crawler_activity")
      .select("source, status, message, fetched, created, updated, pages, created_at")
      .order("created_at", { ascending: false })
      .limit(10),
    supabase
      .from("nextvo_suppliers")
      .select("id, name, country, nigeria_verified, source")
      .order("last_seen_at", { ascending: false })
      .limit(60),
  ]);

  // Any one failing read is reported, not hidden: an empty list and a broken query look
  // identical in the UI otherwise, and this feature's whole point is honesty about data.
  const errors = [products.error, candidates.error, activity.error, suppliers.error]
    .filter(Boolean)
    .map((e) => (e as { message: string }).message);
  const setupRequired = errors.some((m) => /does not exist|relation .* does not exist|schema cache/i.test(m));

  return json({
    sources,
    products: (products.data ?? []).map((row) => mapProduct(row as Record<string, unknown>)),
    candidates: candidates.data ?? [],
    activity: activity.data ?? [],
    suppliers: suppliers.data ?? [],
    errors,
    setup_required: setupRequired,
    migration: "supabase/migrations/20261211000000_nextvo_supplier_intelligence.sql",
  });
}

const crawlSchema = z.object({
  action: z.literal("crawl"),
  source: z.string().trim().min(1).max(40),
  search: z.string().trim().max(120).optional(),
  category: z.string().trim().max(80).optional(),
});

/** POST — run a crawl. The only mutation here, and it writes supplier tables only. */
export async function POST(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }
  const parsed = crawlSchema.safeParse(raw);
  if (!parsed.success) return json({ error: "That crawl request was not valid." }, 400);

  const { source, search, category } = parsed.data;
  const result = await crawlSource(context.supabase, { source, search, category });

  // Log every run, including not-configured and error, so the activity panel is truthful.
  await context.supabase.from("nextvo_crawler_activity").insert({
    source,
    query: { search: search ?? null, category: category ?? null },
    status: result.status,
    message: result.message,
    fetched: result.fetched,
    created: result.created,
    updated: result.updated,
    pages: result.pages,
    skipped: result.skipped,
  });

  const status = result.status === "error" ? 502 : 200;
  return NextResponse.json(result, { status, headers: { "Cache-Control": "private, no-store, max-age=0" } });
}
