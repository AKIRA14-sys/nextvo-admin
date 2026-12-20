import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import {
  buildPreorderSettings,
  estimatedGrossProfit,
  isPreorderProductFilter,
  isPreorderProductSort,
  normalizePreorderThreshold,
  preorderThresholdFromRows,
  sanitizePreorderSearch,
  thresholdState,
  totalSupplierCost,
  validateStockConversion,
  type PreorderProductFilter,
  type PreorderProductSort,
  type SettingRow,
} from "@/lib/preorder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Pre-order product management.
 *
 * GET  — the management list: every product with its Admin-only economics and its real
 *        pre-order counts, joined in the server so the browser never receives a row it
 *        could not have read for itself. Supplier cost and estimated profit travel only
 *        because the caller has already been proven to be an administrator.
 *
 * POST — the three writes this screen owns: the sales threshold, the accepting-pre-orders
 *        switch, and the physical-stock conversion. The conversion runs through the
 *        SECURITY DEFINER function so it cannot be reached without the admin check and
 *        cannot write stock without the arrival confirmation.
 *
 * Nothing here invents a number: counts come from `nextvo_preorder_product_counts`,
 * profit is derived from the view's price minus its generated total, and an unknown cost
 * stays null all the way to the screen.
 */

const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX = 100;

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set_threshold"),
    threshold: z.number().int().min(1).max(1000),
  }),
  z.object({
    action: z.literal("toggle_accepting"),
    product_id: z.string().uuid(),
    preorder_enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("convert_to_stock"),
    product_id: z.string().uuid(),
    stock_quantity: z.number().int().min(1).max(1_000_000),
    confirm_physical_arrival: z.literal(true),
  }),
]);

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/** Escapes LIKE metacharacters so a search box cannot turn into a wildcard pattern. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

type EconomicsRow = {
  product_id: string;
  name: string;
  active: boolean;
  fulfilment_type: string;
  is_preorder: boolean;
  preorder_enabled: boolean;
  preorder_delivery_min_days: number;
  preorder_delivery_max_days: number;
  preorder_message: string;
  selling_price_ngn: number | null;
  stock_quantity: number;
  supplier_cost_ngn: number | null;
  supplier_shipping_cost_ngn: number | null;
  total_supplier_cost_ngn: number | null;
  estimated_profit_ngn: number | null;
  economics_updated_at: string | null;
};

type CountsRow = {
  product_id: string;
  confirmed_paid_preorders: number;
  awaiting_payment: number;
  waiting_to_order: number;
  with_supplier: number;
  in_transit: number;
  in_nigeria: number;
  delayed: number;
  delivered: number;
  stopped: number;
  total_captured: number;
};

const ECONOMICS_COLUMNS =
  "product_id,name,active,fulfilment_type,is_preorder,preorder_enabled,preorder_delivery_min_days,preorder_delivery_max_days,preorder_message,selling_price_ngn,stock_quantity,supplier_cost_ngn,supplier_shipping_cost_ngn,total_supplier_cost_ngn,estimated_profit_ngn,economics_updated_at";

const COUNT_COLUMNS =
  "product_id,confirmed_paid_preorders,awaiting_payment,waiting_to_order,with_supplier,in_transit,in_nigeria,delayed,delivered,stopped,total_captured";

export async function GET(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 403);

  const params = request.nextUrl.searchParams;
  const filterParam = params.get("filter") ?? "all";
  const filter: PreorderProductFilter = isPreorderProductFilter(filterParam) ? filterParam : "all";
  const sortParam = params.get("sort") ?? "name";
  const sort: PreorderProductSort = isPreorderProductSort(sortParam) ? sortParam : "name";
  const search = sanitizePreorderSearch(params.get("search"));
  const page = Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1);
  const pageSizeRaw = Number.parseInt(params.get("page_size") ?? String(PAGE_SIZE_DEFAULT), 10) || PAGE_SIZE_DEFAULT;
  const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1, pageSizeRaw));

  const [thresholdResult, countsResult] = await Promise.all([
    supabase.from("nextvo_store_settings").select("key,value").eq("key", "preorder"),
    supabase.from("nextvo_preorder_product_counts").select(COUNT_COLUMNS),
  ]);
  if (thresholdResult.error)
    return json({ ok: false, error: `Could not read the pre-order settings: ${thresholdResult.error.message}` }, 500);
  if (countsResult.error)
    return json({ ok: false, error: `Could not read pre-order counts: ${countsResult.error.message}` }, 500);

  const threshold = preorderThresholdFromRows((thresholdResult.data ?? []) as SettingRow[]);
  const counts = new Map<string, CountsRow>(
    ((countsResult.data ?? []) as CountsRow[]).map((row) => [row.product_id, row]),
  );

  // The view is the single definition of the Admin-only economics, and it is read with
  // the caller's own row rules: a non-admin would get nothing, so reaching this point
  // already means the session is an administrator.
  let query = supabase.from("nextvo_admin_product_economics").select(ECONOMICS_COLUMNS, { count: "exact" });

  if (filter === "preorder" || filter === "active_preorder" || filter === "disabled_preorder") {
    query = query.eq("is_preorder", true);
    if (filter === "active_preorder") query = query.eq("active", true);
    if (filter === "disabled_preorder") query = query.eq("preorder_enabled", false);
  } else if (filter === "in_stock") {
    query = query.eq("is_preorder", false);
  }
  if (search) query = query.ilike("name", likePattern(search));

  // Sorting by pre-order volume cannot happen in SQL: the counts live in another view.
  // Those rows are fetched whole (a product can have at most a few thousand pre-orders
  // and the list is capped below), so the small set is sorted here instead.
  const sortInSql = sort !== "preorders";
  if (sortInSql) {
    if (sort === "name") query = query.order("name", { ascending: true });
    else if (sort === "profit") query = query.order("estimated_profit_ngn", { ascending: false, nullsFirst: false });
    else if (sort === "price") query = query.order("selling_price_ngn", { ascending: false, nullsFirst: false });
    else query = query.order("economics_updated_at", { ascending: false, nullsFirst: false });
  }

  const from = (page - 1) * pageSize;
  const response = await query.range(from, from + pageSize - 1);
  if (response.error) return json({ ok: false, error: `Could not read products: ${response.error.message}` }, 500);

  const rows = (response.data ?? []) as EconomicsRow[];

  const enriched = rows.map((row) => {
    const countsForProduct = counts.get(row.product_id);
    const confirmed = countsForProduct?.confirmed_paid_preorders ?? 0;
    const totalCost = totalSupplierCost(row.supplier_cost_ngn, row.supplier_shipping_cost_ngn);
    return {
      product_id: row.product_id,
      name: row.name,
      active: row.active,
      fulfilment_type: row.fulfilment_type,
      is_preorder: row.is_preorder,
      preorder_enabled: row.preorder_enabled,
      preorder_delivery_min_days: row.preorder_delivery_min_days,
      preorder_delivery_max_days: row.preorder_delivery_max_days,
      preorder_message: row.preorder_message,
      selling_price_ngn: row.selling_price_ngn,
      stock_quantity: row.stock_quantity,
      supplier_cost_ngn: row.supplier_cost_ngn,
      supplier_shipping_cost_ngn: row.supplier_shipping_cost_ngn,
      total_supplier_cost_ngn: totalCost,
      estimated_profit_ngn: estimatedGrossProfit(row.selling_price_ngn, totalCost),
      preorders: countsForProduct ?? null,
      confirmed_paid_preorders: confirmed,
      threshold_state: row.is_preorder ? thresholdState(confirmed, threshold) : "none",
    };
  });

  if (filter === "approaching") {
    enriched.sort((a, b) => b.confirmed_paid_preorders - a.confirmed_paid_preorders);
  } else if (sort === "preorders") {
    enriched.sort((a, b) =>
      b.confirmed_paid_preorders === a.confirmed_paid_preorders
        ? a.name.localeCompare(b.name)
        : b.confirmed_paid_preorders - a.confirmed_paid_preorders,
    );
  }

  // `approaching` and `preorders` are state sorts computed after the counts exist, so
  // they cannot be pushed into SQL. The page numbers below then describe the filtered
  // set for those two cases only; for every SQL sort they are exact.
  const total = response.count ?? enriched.length;

  return json({
    ok: true,
    threshold,
    filter,
    sort,
    search,
    page,
    page_size: pageSize,
    total,
    products: enriched,
    note: "Supplier cost and estimated profit are Admin-only and are excluded from every customer-facing response.",
  });
}

export async function POST(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 403);

  let input: z.infer<typeof bodySchema>;
  try {
    input = bodySchema.parse(await request.json());
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : "Invalid request." }, 400);
  }

  if (input.action === "set_threshold") {
    const threshold = normalizePreorderThreshold(input.threshold);
    const { data: rows, error: readError } = await supabase
      .from("nextvo_store_settings")
      .select("key,value")
      .eq("key", "preorder");
    if (readError) return json({ ok: false, error: `Could not read the current threshold: ${readError.message}` }, 500);
    const previous = ((rows ?? []) as SettingRow[]).find((row) => row.key === "preorder")?.value;
    const { error: writeError } = await supabase
      .from("nextvo_store_settings")
      .upsert(
        { key: "preorder", value: buildPreorderSettings(threshold, previous), updated_at: new Date().toISOString() },
        { onConflict: "key" },
      );
    if (writeError) return json({ ok: false, error: `Could not save the threshold: ${writeError.message}` }, 500);
    return json({ ok: true, threshold });
  }

  if (input.action === "toggle_accepting") {
    // Only flips the switch on a product that already is a pre-order: turning this on
    // for an in-stock product would silently change its fulfilment mode, which is the
    // product editor's decision to make (with its confirmation), not this toggle's.
    const { data: current, error: readError } = await supabase
      .from("nextvo_admin_product_economics")
      .select("product_id,is_preorder,preorder_enabled")
      .eq("product_id", input.product_id)
      .maybeSingle();
    if (readError) return json({ ok: false, error: `Could not read the product: ${readError.message}` }, 500);
    if (!current) return json({ ok: false, error: "Product not found." }, 404);
    if (!current.is_preorder) {
      return json(
        {
          ok: false,
          error: "This product is not a pre-order. Open it in the product editor to change its fulfilment mode.",
        },
        400,
      );
    }
    // The switch lives on `products`, written through the same guarded function the
    // editor uses, so there is exactly one write path for these fields. Only the two
    // keys being changed are sent: the function treats an omitted field as "leave it
    // alone", so toggling this can never reset the delivery window or the costs.
    const { error: saveError } = await supabase.rpc("nextvo_admin_save_product_preorder", {
      p_product_id: input.product_id,
      p_config: {
        fulfilment_type: "pre_order",
        preorder_enabled: input.preorder_enabled,
      },
    });
    if (saveError)
      return json({ ok: false, error: `Could not update the pre-order switch: ${saveError.message}` }, 500);
    return json({ ok: true, preorder_enabled: input.preorder_enabled });
  }

  // convert_to_stock
  const guard = validateStockConversion({
    confirmPhysicalArrival: input.confirm_physical_arrival,
    stockQuantity: input.stock_quantity,
  });
  if (!guard.ok) return json({ ok: false, error: guard.error }, 400);

  const { data, error } = await supabase.rpc("nextvo_admin_convert_preorder_to_stock", {
    p_product_id: input.product_id,
    p_stock_quantity: guard.stockQuantity,
  });
  if (error) return json({ ok: false, error: error.message }, 400);

  const result = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  return json({ ok: true, product: result ?? null });
}
