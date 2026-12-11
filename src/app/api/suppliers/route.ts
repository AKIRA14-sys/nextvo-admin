import type { NextRequest } from "next/server";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/suppliers — the stored supplier database.
 *
 * Query parameters:
 *   `q`        free-text filter over supplier and listing names
 *   `platform` `ebizan` | `international`
 *   `kind`     `suppliers` (default) | `products`
 *   `limit`    capped at 200
 *
 * Reads only. Supplier costs are admin-only in the database as well as here: RLS is the
 * boundary, this route is the door.
 */

const MAX_LIMIT = 200;

function boundedLimit(raw: string | null, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), MAX_LIMIT);
}

export async function GET(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const params = request.nextUrl.searchParams;
  const kind = params.get("kind") === "products" ? "products" : "suppliers";
  const query = params.get("q")?.trim() ?? "";
  const platform = params.get("platform")?.trim() ?? "";
  const limit = boundedLimit(params.get("limit"), 100);

  if (kind === "suppliers") {
    let select = context.supabase
      .from("nextvo_suppliers")
      .select(
        "id,source_platform,source_key,name,country,location,website,verification,status,source_url,last_checked_at",
      )
      .order("last_checked_at", { ascending: false })
      .limit(limit);
    if (platform) select = select.eq("source_platform", platform);
    if (query) select = select.or(`name.ilike.%${query}%,location.ilike.%${query}%`);
    const { data, error } = await select;
    if (error) return json({ error: error.message }, 500);
    return json({ suppliers: data ?? [] });
  }

  let select = context.supabase
    .from("nextvo_supplier_products")
    .select(
      "id,source_platform,name,description,category,brand,sku,price,currency,price_unit,images,variants,stock_status,stock_note,moq,shipping,country_of_origin,location,signals,source_url,last_discovered_at,last_updated_at,supplier:nextvo_suppliers(id,name,location,country,website,verification)",
    )
    .order("last_discovered_at", { ascending: false })
    .limit(limit);
  if (platform) select = select.eq("source_platform", platform);
  if (query) select = select.or(`name.ilike.%${query}%,category.ilike.%${query}%`);
  const { data, error } = await select;
  if (error) return json({ error: error.message }, 500);
  return json({ products: data ?? [] });
}
