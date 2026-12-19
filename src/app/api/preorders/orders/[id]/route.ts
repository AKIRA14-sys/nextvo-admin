import { NextResponse, type NextRequest } from "next/server";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One pre-order order, in full: every line (in-stock and pre-order alike), the payment
 * ledger's own verdict, the supplier record behind each pre-order line, the complete
 * append-only status history and the customer communication log.
 *
 * Mixed orders are handled by reading the order's items first and attaching fulfilment
 * rows where they exist: an in-stock line has no pre-order row by design, and inventing
 * one to make the join prettier would be inventing fulfilment data.
 *
 * The response includes the LEGAL next statuses for each pre-order line, read from
 * nextvo_preorder_status_transitions, so the interface offers only moves the database
 * will accept instead of showing a dropdown that can fail on submit.
 */

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, { params }: Params) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 403);

  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return json({ ok: false, error: "That is not an order id." }, 400);
  }

  const [
    orderResult,
    itemsResult,
    fulfilmentResult,
    paymentsResult,
    eventsResult,
    notificationsResult,
    statusesResult,
    transitionsResult,
  ] = await Promise.all([
    supabase.from("orders").select("*").eq("id", id).maybeSingle(),
    supabase.from("order_items").select("*").eq("order_id", id).order("created_at"),
    supabase.from("nextvo_order_item_fulfilment").select("*").eq("order_id", id),
    supabase
      .from("nextvo_verified_payments")
      .select("id,provider,payment_reference,amount,currency_code,payment_method,status,created_at,verified_at")
      .eq("order_id", id)
      .order("verified_at", { ascending: false }),
    supabase
      .from("nextvo_order_fulfilment_events")
      .select("*")
      .eq("order_id", id)
      .order("created_at", { ascending: true })
      .order("seq", { ascending: true }),
    supabase
      .from("nextvo_notification_log")
      .select("id,channel,template,recipient_masked,status,error_summary,created_at,detail,schedule_kind")
      .eq("order_id", id)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("nextvo_preorder_statuses")
      .select("code,label,sort_order,is_terminal,needs_confirmation")
      .order("sort_order"),
    supabase.from("nextvo_preorder_status_transitions").select("from_status,to_status"),
  ]);

  const failures = [
    orderResult,
    itemsResult,
    fulfilmentResult,
    paymentsResult,
    eventsResult,
    notificationsResult,
    statusesResult,
    transitionsResult,
  ].find((entry) => entry.error);
  if (failures?.error) return json({ ok: false, error: `Could not load this order: ${failures.error.message}` }, 500);
  if (!orderResult.data) return json({ ok: false, error: "Order not found." }, 404);

  const items = (itemsResult.data ?? []) as Record<string, unknown>[];
  const fulfilment = (fulfilmentResult.data ?? []) as Record<string, unknown>[];
  const fulfilmentByItem = new Map(fulfilment.map((row) => [String(row.order_item_id), row]));

  // Supplier record behind each pre-order line — Admin-only, and only for the products
  // actually on this order.
  const productIds = Array.from(
    new Set(
      items
        .map((item) => item.product_id)
        .filter((value): value is string => typeof value === "string" && value.length > 0),
    ),
  );
  const detailsResult = productIds.length
    ? await supabase
        .from("nextvo_admin_product_details")
        .select("product_id,supplier_name,supplier_product_url,supplier_price,supplier_currency")
        .in("product_id", productIds)
    : { data: [], error: null };
  if (detailsResult.error)
    return json({ ok: false, error: `Could not read supplier details: ${detailsResult.error.message}` }, 500);
  const detailsByProduct = new Map(
    (
      (detailsResult.data ?? []) as {
        product_id: string;
        supplier_name: string;
        supplier_product_url: string;
        supplier_price: number | null;
        supplier_currency: string;
      }[]
    ).map((row) => [row.product_id, row]),
  );

  const statuses = (statusesResult.data ?? []) as {
    code: string;
    label: string;
    sort_order: number;
    is_terminal: boolean;
    needs_confirmation: boolean;
  }[];
  const transitions = (transitionsResult.data ?? []) as { from_status: string; to_status: string }[];
  const allowedFrom = (from: string | null) =>
    from === null
      ? // Pre-confirmation: only the ledger may confirm it, or the order may be stopped.
        ["preorder_confirmed", "cancelled"]
      : transitions.filter((entry) => entry.from_status === from).map((entry) => entry.to_status);

  const lines = items.map((item) => {
    const row = fulfilmentByItem.get(String(item.id)) ?? null;
    const details = item.product_id ? detailsByProduct.get(String(item.product_id)) : undefined;
    const isPreorder = Boolean(row && row.fulfilment_type === "pre_order");
    return {
      order_item_id: String(item.id),
      product_id: (item.product_id as string | null) ?? null,
      product_name: String(item.product_name ?? ""),
      quantity: Number(item.quantity ?? 0),
      unit_price_ngn: Number(item.unit_price_ngn ?? 0),
      line_total_ngn: Number(item.line_total_ngn ?? 0),
      fulfilment_type: row ? String(row.fulfilment_type) : "in_stock",
      is_preorder: isPreorder,
      status: row ? (row.status as string | null) : null,
      status_label: row?.status
        ? (statuses.find((entry) => entry.code === row.status)?.label ?? String(row.status))
        : isPreorder
          ? "Awaiting payment"
          : "In stock",
      supplier_cost_ngn: row ? (row.supplier_cost_ngn as number | null) : null,
      selling_price_ngn: row ? (row.selling_price_ngn as number | null) : Number(item.unit_price_ngn ?? 0),
      estimated_profit_ngn: row ? (row.estimated_profit_ngn as number | null) : null,
      preorder_delivery_min_days: row ? (row.preorder_delivery_min_days as number | null) : null,
      preorder_delivery_max_days: row ? (row.preorder_delivery_max_days as number | null) : null,
      preorder_message: row ? (row.preorder_message as string | null) : null,
      supplier_tracking_number: row ? (row.supplier_tracking_number as string | null) : null,
      supplier_tracking_url: row ? (row.supplier_tracking_url as string | null) : null,
      speedaf_tracking_number: row ? (row.speedaf_tracking_number as string | null) : null,
      speedaf_tracking_url: row ? (row.speedaf_tracking_url as string | null) : null,
      estimated_delivery_date: row ? (row.estimated_delivery_date as string | null) : null,
      actual_delivery_date: row ? (row.actual_delivery_date as string | null) : null,
      last_verified_tracking_update: row ? (row.last_verified_tracking_update as string | null) : null,
      supplier: details
        ? {
            name: details.supplier_name,
            url: details.supplier_product_url,
            price: details.supplier_price,
            currency: details.supplier_currency,
          }
        : null,
      allowed_next_statuses: isPreorder ? allowedFrom(row?.status as string | null) : [],
      needs_confirmation: isPreorder
        ? Boolean(row?.status && statuses.find((entry) => entry.code === row.status)?.needs_confirmation)
        : false,
    };
  });

  const verified = (paymentsResult.data ?? []) as {
    id: string;
    provider: string;
    payment_reference: string;
    amount: number;
    currency_code: string;
    payment_method: string;
    status: string;
    created_at: string;
    verified_at: string | null;
  }[];

  return json({
    ok: true,
    order: orderResult.data,
    lines,
    payments: verified,
    payment_verified: verified.some((entry) => entry.status === "verified"),
    // The client-informed column is returned for display only, clearly separated from
    // the ledger's verdict so nobody mistakes one for the other.
    payment_status_client_reported: (orderResult.data as { payment_status?: string }).payment_status ?? null,
    events: eventsResult.data ?? [],
    notifications: notificationsResult.data ?? [],
    statuses,
    note: "Supplier cost and estimated profit are Admin-only snapshots taken at purchase.",
  });
}
