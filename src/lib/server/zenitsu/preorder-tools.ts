import { notOrderedDaysFromRows, preorderThresholdFromRows, thresholdState } from "@/lib/preorder";
import type { ToolContext, ToolResult } from "@/lib/server/zenitsu/tools";

/**
 * Read-only pre-order tools for Zenitsu.
 *
 * Every answer here is a row in Supabase: the fulfilment snapshot table, the counts view
 * or the economics view. Nothing is estimated, nothing is remembered from a previous
 * conversation, and a failed read reports `data_available: false` instead of an empty
 * list — "zero pre-orders in transit" and "I could not read pre-orders in transit" are
 * different answers and the model must be able to tell them apart.
 *
 * Supplier cost and estimated profit are Admin-only columns; the tools run on the
 * admin-scoped client the chat surface already uses, and no result of theirs is ever
 * written into a customer-visible surface.
 */

function failure(tool: string, note: string, now: Date): ToolResult {
  return { tool, data_available: false, note, read_at: now.toISOString() };
}

function readAt(now: Date): string {
  return now.toISOString();
}

function ok(tool: string, data: unknown, now: Date): ToolResult {
  return { tool, data_available: true, read_at: readAt(now), data };
}

/** Bounded scans: a chat answer is a page, not a table dump. */
const STATUS_SCAN_LIMIT = 5000;
const LIST_LIMIT = 10;

type StatusCount = { status: string | null; count: number };

/**
 * Counts for every pre-order line, over a bounded scan.
 *
 * The dashboard's cards read the same table the same way, so Zenitsu and the screen
 * cannot disagree; `capped` is reported when the bound was hit rather than silently
 * under-counting.
 */
export async function preorderFulfilmentOverview(
  args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const supabase = context.supabase;
  const [linesResult, labelsResult, awaitingResult, transitResult, delayedResult, arrivedResult] = await Promise.all([
    supabase.from("nextvo_order_item_fulfilment").select("status,order_id,order_item_id").limit(STATUS_SCAN_LIMIT),
    supabase.from("nextvo_preorder_statuses").select("code,label,sort_order").order("sort_order"),
    supabase
      .from("nextvo_order_item_fulfilment")
      .select("order_item_id,status,order:orders!inner(tracking_code),item:order_items!inner(product_name)")
      .in("status", ["waiting_to_order", "ordered_from_supplier", "awaiting_supplier_dispatch"])
      .order("updated_at", { ascending: true })
      .limit(LIST_LIMIT),
    supabase
      .from("nextvo_order_item_fulfilment")
      .select("order_item_id,status,order:orders!inner(tracking_code),item:order_items!inner(product_name)")
      .eq("status", "in_transit_from_china")
      .order("updated_at", { ascending: true })
      .limit(LIST_LIMIT),
    supabase
      .from("nextvo_order_item_fulfilment")
      .select("order_item_id,status,order:orders!inner(tracking_code),item:order_items!inner(product_name)")
      .eq("status", "delayed")
      .order("updated_at", { ascending: true })
      .limit(LIST_LIMIT),
    supabase
      .from("nextvo_order_item_fulfilment")
      .select("order_item_id,status,order:orders!inner(tracking_code),item:order_items!inner(product_name)")
      .in("status", ["arrived_in_nigeria", "with_speedaf", "out_for_delivery"])
      .order("updated_at", { ascending: true })
      .limit(LIST_LIMIT),
  ]);

  if (linesResult.error)
    return failure("preorder_fulfilment_overview", `Could not read pre-order lines: ${linesResult.error.message}`, now);
  if (labelsResult.error)
    return failure("preorder_fulfilment_overview", `Could not read status labels: ${labelsResult.error.message}`, now);

  const labelByCode = new Map(
    ((labelsResult.data ?? []) as { code: string; label: string }[]).map((row) => [row.code, row.label]),
  );

  const counts: Record<string, number> = {};
  let awaitingPayment = 0;
  const rows = (linesResult.data ?? []) as unknown as StatusCount[];
  for (const row of rows) {
    if (row.status === null) awaitingPayment += 1;
    else counts[row.status] = (counts[row.status] ?? 0) + 1;
  }

  const summarise = (result: { error: { message: string } | null; data: unknown }) => {
    if (result.error) return { error: result.error.message, rows: [] as unknown[] };
    return {
      error: null,
      rows: (
        (result.data ?? []) as {
          order: { tracking_code: string }[] | { tracking_code: string };
          item: { product_name: string }[] | { product_name: string };
          status: string;
        }[]
      ).map((row) => {
        const order = Array.isArray(row.order) ? row.order[0] : row.order;
        const item = Array.isArray(row.item) ? row.item[0] : row.item;
        return {
          tracking_code: order?.tracking_code ?? "unknown order",
          product_name: item?.product_name ?? "unknown product",
          status: row.status,
          status_label: labelByCode.get(row.status) ?? row.status,
        };
      }),
    };
  };

  const awaiting = summarise(awaitingResult);
  const transit = summarise(transitResult);
  const delayed = summarise(delayedResult);
  const arrived = summarise(arrivedResult);

  const partialFailure = [awaiting, transit, delayed, arrived].find((entry) => entry.error);
  if (partialFailure) {
    return failure("preorder_fulfilment_overview", `Some lists could not be read: ${partialFailure.error}`, now);
  }

  return ok(
    "preorder_fulfilment_overview",
    {
      total_lines: rows.length,
      capped: rows.length >= STATUS_SCAN_LIMIT,
      awaiting_payment: awaitingPayment,
      counts_by_status: Object.fromEntries(
        Object.entries(counts).map(([code, count]) => [labelByCode.get(code) ?? code, count]),
      ),
      awaiting_supplier_order: awaiting.rows,
      in_transit_from_china: transit.rows,
      delayed: delayed.rows,
      in_nigeria: arrived.rows,
      note: "Counts are lines in nextvo_order_item_fulfilment; lists are the first 10 by recency. awaiting payment means no status yet — the payment ledger has not confirmed it.",
    },
    now,
  );
}

/** Products at or approaching the configured paid threshold, straight from the view. */
export async function preorderProductsAtThreshold(
  _args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const supabase = context.supabase;
  const [countsResult, settingsResult] = await Promise.all([
    supabase
      .from("nextvo_preorder_product_counts")
      .select("product_id,confirmed_paid_preorders")
      .limit(STATUS_SCAN_LIMIT),
    supabase.from("nextvo_store_settings").select("key,value"),
  ]);
  if (countsResult.error)
    return failure(
      "preorder_products_at_threshold",
      `Could not read pre-order counts: ${countsResult.error.message}`,
      now,
    );
  if (settingsResult.error)
    return failure("preorder_products_at_threshold", `Could not read settings: ${settingsResult.error.message}`, now);

  const threshold = preorderThresholdFromRows(settingsResult.data ?? []);
  const rows = (countsResult.data ?? []) as { product_id: string; confirmed_paid_preorders: number }[];
  const relevant = rows.filter((row) => thresholdState(row.confirmed_paid_preorders, threshold) !== "none");

  let names: Record<string, string> = {};
  if (relevant.length > 0) {
    const { data: products, error } = await supabase
      .from("products")
      .select("id,name")
      .in(
        "id",
        relevant.map((row) => row.product_id),
      )
      .limit(STATUS_SCAN_LIMIT);
    if (error) return failure("preorder_products_at_threshold", `Could not read product names: ${error.message}`, now);
    names = Object.fromEntries(((products ?? []) as { id: string; name: string }[]).map((row) => [row.id, row.name]));
  }

  const atThreshold = relevant
    .filter((row) => thresholdState(row.confirmed_paid_preorders, threshold) === "reached")
    .map((row) => ({
      product_id: row.product_id,
      name: names[row.product_id] ?? "unknown product",
      confirmed_paid: row.confirmed_paid_preorders,
      threshold,
      action:
        "Convert only after confirming physical arrival and entering the actual quantity — the conversion is an admin action, never automatic.",
    }));

  const approaching = relevant
    .filter((row) => thresholdState(row.confirmed_paid_preorders, threshold) === "approaching")
    .map((row) => ({
      product_id: row.product_id,
      name: names[row.product_id] ?? "unknown product",
      confirmed_paid: row.confirmed_paid_preorders,
      threshold,
    }));

  return ok(
    "preorder_products_at_threshold",
    {
      threshold,
      not_ordered_days: notOrderedDaysFromRows(settingsResult.data ?? []),
      at_threshold: atThreshold,
      approaching,
      products_with_preorders: rows.length,
      note: "Confirmed paid counts come from nextvo_preorder_product_counts; cancelled and refunded lines are not counted.",
    },
    now,
  );
}

/** Most pre-order products by paid units, with the estimated gross profit beside them. */
export async function preorderProductPerformance(
  _args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const supabase = context.supabase;
  const [economicsResult, countsResult] = await Promise.all([
    supabase
      .from("nextvo_admin_product_economics")
      .select("product_id,name,selling_price_ngn,total_supplier_cost_ngn,estimated_profit_ngn,is_preorder")
      .eq("is_preorder", true)
      .limit(STATUS_SCAN_LIMIT),
    supabase
      .from("nextvo_preorder_product_counts")
      .select("product_id,confirmed_paid_preorders")
      .limit(STATUS_SCAN_LIMIT),
  ]);
  if (economicsResult.error)
    return failure(
      "preorder_product_performance",
      `Could not read product economics: ${economicsResult.error.message}`,
      now,
    );
  if (countsResult.error)
    return failure(
      "preorder_product_performance",
      `Could not read pre-order counts: ${countsResult.error.message}`,
      now,
    );

  const paidByProduct = new Map(
    ((countsResult.data ?? []) as { product_id: string; confirmed_paid_preorders: number }[]).map((row) => [
      row.product_id,
      row.confirmed_paid_preorders,
    ]),
  );

  const rows = (
    (economicsResult.data ?? []) as {
      product_id: string;
      name: string;
      selling_price_ngn: number;
      total_supplier_cost_ngn: number;
      estimated_profit_ngn: number;
    }[]
  )
    .map((row) => ({
      product_id: row.product_id,
      name: row.name,
      confirmed_paid: paidByProduct.get(row.product_id) ?? 0,
      selling_price_ngn: Number(row.selling_price_ngn),
      total_supplier_cost_ngn: Number(row.total_supplier_cost_ngn),
      estimated_gross_profit_ngn: Number(row.estimated_profit_ngn),
    }))
    .sort((a, b) => b.confirmed_paid - a.confirmed_paid || b.estimated_gross_profit_ngn - a.estimated_gross_profit_ngn)
    .slice(0, LIST_LIMIT);

  return ok(
    "preorder_product_performance",
    {
      products: rows,
      note: "Estimated gross profit = selling price − total supplier cost, from nextvo_admin_product_economics. It excludes fees, packaging, local delivery and every other expense — it is an estimate, never confirmed net profit.",
    },
    now,
  );
}

/** One order's pre-order lines: status, tracking numbers and dates, as stored. */
export async function preorderTrackingLookup(
  args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const code = typeof args.order === "string" ? args.order.trim() : "";
  if (!code)
    return failure("preorder_tracking_lookup", 'Give the order\'s tracking code, e.g. {"order":"NVPRE0001"}.', now);

  const supabase = context.supabase;
  const orderResult = await supabase.from("orders").select("id,tracking_code").eq("tracking_code", code).maybeSingle();
  if (orderResult.error)
    return failure("preorder_tracking_lookup", `Could not read the order: ${orderResult.error.message}`, now);
  if (!orderResult.data) {
    // A missing order is a real answer — no order has that code — not a data outage.
    return ok(
      "preorder_tracking_lookup",
      { order: code, found: false, lines: [], note: "No order has that tracking code." },
      now,
    );
  }

  const [linesResult, labelsResult] = await Promise.all([
    supabase
      .from("nextvo_order_item_fulfilment")
      .select(
        `order_item_id,status,estimated_delivery_date,actual_delivery_date,last_verified_tracking_update,
         supplier_tracking_number,supplier_tracking_url,speedaf_tracking_number,speedaf_tracking_url,
         item:order_items!inner(product_name,quantity)`,
      )
      .eq("order_id", (orderResult.data as { id: string }).id),
    supabase.from("nextvo_preorder_statuses").select("code,label"),
  ]);
  if (linesResult.error)
    return failure("preorder_tracking_lookup", `Could not read tracking rows: ${linesResult.error.message}`, now);
  if (labelsResult.error)
    return failure("preorder_tracking_lookup", `Could not read status labels: ${labelsResult.error.message}`, now);

  const labelByCode = new Map(
    ((labelsResult.data ?? []) as { code: string; label: string }[]).map((row) => [row.code, row.label]),
  );

  type LineRow = {
    status: string | null;
    estimated_delivery_date: string | null;
    actual_delivery_date: string | null;
    last_verified_tracking_update: string | null;
    supplier_tracking_number: string | null;
    supplier_tracking_url: string | null;
    speedaf_tracking_number: string | null;
    speedaf_tracking_url: string | null;
    item: { product_name: string; quantity: number }[] | { product_name: string; quantity: number };
  };
  const lines = ((linesResult.data ?? []) as LineRow[]).map((row) => {
    const item = Array.isArray(row.item) ? row.item[0] : row.item;
    return {
      product_name: item?.product_name ?? "unknown product",
      quantity: item?.quantity ?? null,
      status: row.status,
      status_label: row.status ? (labelByCode.get(row.status) ?? row.status) : "awaiting payment",
      supplier_tracking_number: row.supplier_tracking_number,
      supplier_tracking_url: row.supplier_tracking_url,
      speedaf_tracking_number: row.speedaf_tracking_number,
      speedaf_tracking_url: row.speedaf_tracking_url,
      estimated_delivery_date: row.estimated_delivery_date,
      actual_delivery_date: row.actual_delivery_date,
      last_verified_tracking_update: row.last_verified_tracking_update,
    };
  });

  return ok(
    "preorder_tracking_lookup",
    {
      order: code,
      found: true,
      lines,
      note: "Tracking values are exactly what an administrator saved; a null means nothing has been recorded, never that a number exists somewhere else.",
    },
    now,
  );
}
