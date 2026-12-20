import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { preorderThresholdFromRows } from "@/lib/preorder";
import {
  buildPreorderAdminAlert,
  buildPreorderCustomerMessage,
  type PreorderMessageFacts,
} from "@/lib/server/preorder-notifications";
import { sendPreorderNotification, type PreorderSendResult } from "@/lib/server/preorder-notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Pre-order orders: the dashboard counts, the list, and the two writes.
 *
 * GET  — counts by status plus one page of pre-order order items, each joined to its
 *        order and its order line. Every figure is a row in Supabase; there is no
 *        derived total that could disagree with the table below it. Payment truth comes
 *        from `nextvo_verified_payments` (admin-readable, written only by the signed
 *        webhook), never from the client-informed `orders.payment_status`.
 *
 * POST — `set_status` and `save_tracking`, both of which run through the SECURITY
 *        DEFINER functions in 20261217120000_nextvo_preorder_fulfilment_admin.sql so the
 *        transition matrix, the confirmation rule and the payment-ledger gate are
 *        enforced by the database rather than by this file.
 *
 * Supplier cost and estimated profit appear here because the caller has already been
 * proven to be an administrator; the same payload shape is never produced for anyone
 * else, because a non-admin never gets past the gate above.
 */

const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX = 100;
/** Counts are aggregated in SQL's absence of GROUP BY, over a bounded scan. */
const COUNT_SCAN_LIMIT = 5000;

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set_status"),
    order_item_id: z.string().uuid(),
    status: z.string().min(1).max(64),
    note: z.string().max(500).optional(),
    confirm: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("save_tracking"),
    order_item_id: z.string().uuid(),
    supplier_tracking_number: z.string().max(100).optional(),
    supplier_tracking_url: z.string().max(500).optional(),
    speedaf_tracking_number: z.string().max(100).optional(),
    speedaf_tracking_url: z.string().max(500).optional(),
    estimated_delivery_date: z.string().max(20).optional(),
    actual_delivery_date: z.string().max(20).optional(),
  }),
]);

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

/** Statuses the dashboard puts on a card, in the brief's order. */
const COUNT_KEYS = [
  "preorder_confirmed",
  "waiting_to_order",
  "ordered_from_supplier",
  "awaiting_supplier_dispatch",
  "in_transit_from_china",
  "arrived_in_nigeria",
  "with_speedaf",
  "out_for_delivery",
  "delivered",
  "delayed",
  "cancelled",
  "refunded",
] as const;

type Counts = Record<(typeof COUNT_KEYS)[number], number> & { total: number; awaiting_payment: number };

function emptyCounts(): Counts {
  const counts = { total: 0, awaiting_payment: 0 } as Counts;
  for (const key of COUNT_KEYS) counts[key] = 0;
  return counts;
}

type FulfilmentRow = {
  order_item_id: string;
  order_id: string;
  status: string | null;
  supplier_cost_ngn: number | null;
  selling_price_ngn: number | null;
  estimated_profit_ngn: number | null;
  preorder_delivery_min_days: number | null;
  preorder_delivery_max_days: number | null;
  supplier_tracking_number: string | null;
  speedaf_tracking_number: string | null;
  estimated_delivery_date: string | null;
  created_at: string;
  updated_at: string;
  order: {
    id: string;
    tracking_code: string;
    customer_name: string;
    customer_email: string;
    customer_phone: string | null;
    payment_status: string;
    paid_at: string | null;
    created_at: string;
    total_amount_ngn: number;
    status: string;
  } | null;
  item: {
    id: string;
    product_id: string | null;
    product_name: string;
    quantity: number;
    unit_price_ngn: number;
    line_total_ngn: number;
  } | null;
};

const ROW_COLUMNS = `
  order_item_id,order_id,status,supplier_cost_ngn,selling_price_ngn,estimated_profit_ngn,
  preorder_delivery_min_days,preorder_delivery_max_days,supplier_tracking_number,speedaf_tracking_number,
  estimated_delivery_date,created_at,updated_at,
  order:orders!inner(id,tracking_code,customer_name,customer_email,customer_phone,payment_status,paid_at,created_at,total_amount_ngn,status),
  item:order_items!inner(id,product_id,product_name,quantity,unit_price_ngn,line_total_ngn)
`;

export async function GET(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 403);

  const params = request.nextUrl.searchParams;
  const statusFilter = (params.get("status") ?? "").trim();
  const search = (params.get("search") ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const page = Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1);
  const pageSizeRaw = Number.parseInt(params.get("page_size") ?? String(PAGE_SIZE_DEFAULT), 10) || PAGE_SIZE_DEFAULT;
  const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1, pageSizeRaw));

  // --- counts: every pre-order row in range, grouped here -----------------------------
  // PostgREST has no GROUP BY, so the statuses are read (bounded) and counted in the
  // server. Hitting the bound sets `capped` rather than silently under-reporting.
  const scan = await supabase
    .from("nextvo_order_item_fulfilment")
    .select("order_id,status", { count: "exact" })
    .eq("fulfilment_type", "pre_order")
    .order("created_at", { ascending: false })
    .limit(COUNT_SCAN_LIMIT);
  if (scan.error) return json({ ok: false, error: `Could not read pre-order statuses: ${scan.error.message}` }, 500);

  const counts = emptyCounts();
  for (const row of (scan.data ?? []) as { status: string | null }[]) {
    counts.total += 1;
    if (row.status === null) {
      counts.awaiting_payment += 1;
      continue;
    }
    if (row.status in counts) counts[row.status as keyof Counts] += 1;
  }

  // --- the list ------------------------------------------------------------------------
  let query = supabase
    .from("nextvo_order_item_fulfilment")
    .select(ROW_COLUMNS, { count: "exact" })
    .eq("fulfilment_type", "pre_order");

  if (statusFilter === "awaiting_payment") {
    query = query.is("status", null);
  } else if (statusFilter === "cancelled_or_refunded") {
    query = query.in("status", ["cancelled", "refunded"]);
  } else if (statusFilter) {
    query = query.eq("status", statusFilter);
  }

  if (search) {
    // Search spans three tables, so each is asked plainly and the ids are combined
    // here. Building one giant OR across embeddings would be shorter and far harder
    // to reason about when a filter returns nothing.
    const [byOrder, byItem, byTracking] = await Promise.all([
      supabase
        .from("orders")
        .select("id")
        .or(`customer_name.ilike.${likePattern(search)},tracking_code.ilike.${likePattern(search)}`)
        .limit(300),
      supabase.from("order_items").select("order_id").ilike("product_name", likePattern(search)).limit(300),
      supabase
        .from("nextvo_order_item_fulfilment")
        .select("order_id")
        .eq("fulfilment_type", "pre_order")
        .or(
          `supplier_tracking_number.ilike.${likePattern(search)},speedaf_tracking_number.ilike.${likePattern(search)}`,
        )
        .limit(300),
    ]);
    if (byOrder.error || byItem.error || byTracking.error) {
      const failure = byOrder.error || byItem.error || byTracking.error;
      return json({ ok: false, error: `Search failed: ${failure?.message}` }, 500);
    }
    const ids = new Set<string>();
    for (const row of (byOrder.data ?? []) as { id: string }[]) ids.add(row.id);
    for (const row of (byItem.data ?? []) as { order_id: string }[]) ids.add(row.order_id);
    for (const row of (byTracking.data ?? []) as { order_id: string }[]) ids.add(row.order_id);
    if (ids.size === 0) {
      return json({
        ok: true,
        counts,
        capped: (scan.data ?? []).length >= COUNT_SCAN_LIMIT,
        total: 0,
        page,
        page_size: pageSize,
        orders: [],
        search,
      });
    }
    query = query.in("order_id", Array.from(ids).slice(0, 500));
  }

  query = query.order("created_at", { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);
  const response = await query;
  if (response.error)
    return json({ ok: false, error: `Could not read pre-order orders: ${response.error.message}` }, 500);

  // `!inner` embeds come back as objects at runtime; the generated select type models the
  // relationship as an array, so the cast goes through `unknown` rather than pretending the
  // two shapes overlap.
  const rows = (response.data ?? []) as unknown as FulfilmentRow[];
  const orderIds = Array.from(new Set(rows.map((row) => row.order_id)));

  // Payment truth, asked once for the page: only the signed ledger decides "paid".
  const payments = orderIds.length
    ? await supabase
        .from("nextvo_verified_payments")
        .select("order_id,provider,amount,status,verified_at")
        .in("order_id", orderIds)
        .eq("status", "verified")
        .order("verified_at", { ascending: false })
    : { data: [], error: null };
  if (payments.error)
    return json({ ok: false, error: `Could not read verified payments: ${payments.error.message}` }, 500);

  const verifiedByOrder = new Map<string, { provider: string; amount: number; verified_at: string | null }>();
  for (const row of (payments.data ?? []) as {
    order_id: string;
    provider: string;
    amount: number;
    verified_at: string | null;
  }[]) {
    if (!verifiedByOrder.has(row.order_id))
      verifiedByOrder.set(row.order_id, { provider: row.provider, amount: row.amount, verified_at: row.verified_at });
  }

  const orders = rows.map((row) => ({
    order_item_id: row.order_item_id,
    order_id: row.order_id,
    status: row.status,
    customer_name: row.order?.customer_name ?? "",
    customer_contact: {
      email: row.order?.customer_email ?? "",
      phone: row.order?.customer_phone ?? null,
      // Contact details are shown because the caller is an authorised administrator and
      // the customer supplied them for this order at checkout; `authorised` is false
      // only when there is no contact to show at all.
      authorised: Boolean(row.order?.customer_email || row.order?.customer_phone),
    },
    tracking_code: row.order?.tracking_code ?? "",
    product_name: row.item?.product_name ?? "",
    quantity: row.item?.quantity ?? 0,
    selling_price_ngn: row.selling_price_ngn,
    supplier_cost_ngn: row.supplier_cost_ngn,
    estimated_profit_ngn: row.estimated_profit_ngn,
    paid_at: verifiedByOrder.get(row.order_id)?.verified_at ?? row.order?.paid_at ?? null,
    payment_verified: verifiedByOrder.has(row.order_id),
    created_at: row.created_at,
    supplier_tracking_number: row.supplier_tracking_number,
    speedaf_tracking_number: row.speedaf_tracking_number,
    estimated_delivery_date: row.estimated_delivery_date,
  }));

  return json({
    ok: true,
    counts,
    capped: (scan.data ?? []).length >= COUNT_SCAN_LIMIT,
    scan_limit: COUNT_SCAN_LIMIT,
    total: response.count ?? orders.length,
    page,
    page_size: pageSize,
    orders,
    search: search || undefined,
    status: statusFilter || undefined,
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

  if (input.action === "set_status") {
    const { data, error } = await supabase.rpc("nextvo_admin_set_fulfilment_status", {
      p_order_item_id: input.order_item_id,
      p_status: input.status,
      p_note: input.note ?? null,
      p_confirm: input.confirm ?? false,
    });
    if (error) return json({ ok: false, error: error.message }, 400);
    const result = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    const notification = await notifyAfterStatusChange(supabase, input.order_item_id, result);
    return json({ ok: true, transition: result ?? null, notification });
  }

  const { data, error } = await supabase.rpc("nextvo_admin_save_tracking", {
    p_order_item_id: input.order_item_id,
    p_tracking: {
      supplier_tracking_number: input.supplier_tracking_number ?? "",
      supplier_tracking_url: input.supplier_tracking_url ?? "",
      speedaf_tracking_number: input.speedaf_tracking_number ?? "",
      speedaf_tracking_url: input.speedaf_tracking_url ?? "",
      estimated_delivery_date: input.estimated_delivery_date ?? "",
      actual_delivery_date: input.actual_delivery_date ?? "",
    },
  });
  if (error) return json({ ok: false, error: error.message }, 400);
  const result = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  const notification = await notifyAfterTrackingSave(supabase, input.order_item_id, result);

  return json({ ok: true, tracking: result ?? null, notification });
}

// ------------------------------------------------------------------------------------
// Part 4: what happens after the database has accepted a change.
//
// The status and tracking writes are already done and already true when these run; a
// notification failure never rolls anything back and never turns a saved change into an
// error. Everything reported here comes from the provider's own answer via the
// notification gate — "sent" is only ever Meta accepting the request, and an
// unconfigured service reports `skipped` with its reason rather than inventing a
// delivery.
// ------------------------------------------------------------------------------------

type NotificationReport = { status: string; reason: string };

function report(result: PreorderSendResult): NotificationReport {
  return { status: result.status, reason: result.reason };
}

function unavailable(reason: string): NotificationReport {
  return { status: "skipped", reason };
}

/** The line, its order and its product — the facts every template is built from. */
async function loadLineFacts(
  supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>,
  orderItemId: string,
): Promise<
  | (PreorderMessageFacts & {
      orderId: string | null;
      phone: string | null;
      productId: string | null;
      status: string | null;
    })
  | null
> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("nextvo_order_item_fulfilment")
    .select(
      `order_item_id,order_id,status,estimated_delivery_date,
       supplier_tracking_number,supplier_tracking_url,speedaf_tracking_number,speedaf_tracking_url,
       preorder_delivery_min_days,preorder_delivery_max_days,
       order:orders(id,tracking_code,customer_name,customer_phone),
       item:order_items(product_name,product_id,quantity)`,
    )
    .eq("order_item_id", orderItemId)
    .maybeSingle();
  if (error || !data) return null;

  type Embed = { id: string; tracking_code: string; customer_name: string; customer_phone: string | null };
  type ItemEmbed = { product_name: string; product_id: string | null; quantity: number };
  const row = data as unknown as {
    order_id: string;
    status: string | null;
    estimated_delivery_date: string | null;
    supplier_tracking_number: string | null;
    supplier_tracking_url: string | null;
    speedaf_tracking_number: string | null;
    speedaf_tracking_url: string | null;
    preorder_delivery_min_days: number | null;
    preorder_delivery_max_days: number | null;
    order: Embed[] | Embed | null;
    item: ItemEmbed[] | ItemEmbed | null;
  };
  const order = Array.isArray(row.order) ? row.order[0] : row.order;
  const item = Array.isArray(row.item) ? row.item[0] : row.item;
  if (!order) return null;

  return {
    orderId: row.order_id,
    phone: order.customer_phone,
    productId: item?.product_id ?? null,
    status: row.status,
    trackingCode: order.tracking_code,
    customerName: order.customer_name,
    productName: item?.product_name ?? null,
    quantity: item?.quantity ?? null,
    deliveryMinDays: row.preorder_delivery_min_days,
    deliveryMaxDays: row.preorder_delivery_max_days,
    estimatedDeliveryDate: row.estimated_delivery_date,
    statusLabel: null, // filled in by the caller when a status label is needed
    supplierTrackingNumber: row.supplier_tracking_number,
    supplierTrackingUrl: row.supplier_tracking_url,
    speedafTrackingNumber: row.speedaf_tracking_number,
    speedafTrackingUrl: row.speedaf_tracking_url,
  };
}

/** Code → human label, read once per request. */
async function loadStatusLabels(
  admin: NonNullable<Awaited<ReturnType<typeof getSupabaseAdminClient>>>,
): Promise<Map<string, string>> {
  const { data } = await admin.from("nextvo_preorder_statuses").select("code,label");
  return new Map(((data ?? []) as { code: string; label: string }[]).map((row) => [row.code, row.label]));
}

async function notifyAfterStatusChange(
  session: Awaited<ReturnType<typeof getSupabaseServerClient>>,
  orderItemId: string,
  transition: Record<string, unknown> | null,
): Promise<NotificationReport> {
  const admin = getSupabaseAdminClient();
  if (!admin) return unavailable("Notification service is not configured (SUPABASE_SERVICE_ROLE_KEY missing).");

  const facts = await loadLineFacts(session, orderItemId);
  if (!facts?.orderId) return unavailable("The line could not be re-read after the change; nothing was sent.");

  const toStatus = String(transition?.to_status ?? facts.status ?? "");
  const labels = await loadStatusLabels(admin);
  const statusLabel = labels.get(toStatus) ?? toStatus;
  const messageFacts: PreorderMessageFacts = { ...facts, statusLabel };

  // Which customer message this transition earns, if any.
  let customerTemplate: "payment_confirmed" | "arrived_nigeria" | null = null;
  if (toStatus === "preorder_confirmed") customerTemplate = "payment_confirmed";
  if (toStatus === "arrived_in_nigeria") customerTemplate = "arrived_nigeria";

  let customerResult: PreorderSendResult | null = null;
  if (customerTemplate) {
    customerResult = await sendPreorderNotification(admin, {
      kind: customerTemplate === "payment_confirmed" ? "preorder_payment_confirmed" : "preorder_arrived_update",
      message: buildPreorderCustomerMessage(customerTemplate, messageFacts),
      phone: facts.phone,
      orderId: facts.orderId,
      dedupExtra: { line: orderItemId },
    });
  }

  // The owner's side of the same event, plus a heads-up when a customer message failed.
  const alerts: string[] = [];
  if (toStatus === "preorder_confirmed") {
    const thresholdLine = await thresholdCountLine(admin, facts.productId);
    const alert = buildPreorderAdminAlert("preorder_confirmed", {
      trackingCode: facts.trackingCode,
      productName: facts.productName,
      quantity: facts.quantity,
      ...thresholdLine,
    });
    if (alert) alerts.push(alert);
  }
  if (toStatus === "arrived_in_nigeria") {
    const alert = buildPreorderAdminAlert("arrived_nigeria", {
      trackingCode: facts.trackingCode,
      productName: facts.productName,
    });
    if (alert) alerts.push(alert);
  }
  if (toStatus === "delayed") {
    const alert = buildPreorderAdminAlert("delayed", {
      trackingCode: facts.trackingCode,
      productName: facts.productName,
      statusLabel: labels.get(String(transition?.from_status ?? "")) ?? "its previous status",
    });
    if (alert) alerts.push(alert);
  }
  if (customerResult?.status === "failed") {
    const alert = buildPreorderAdminAlert("notification_failed", {
      trackingCode: facts.trackingCode,
      reason: customerResult.reason,
    });
    if (alert) alerts.push(alert);
  }

  for (const alert of alerts) {
    await sendPreorderNotification(admin, {
      kind: "preorder_admin_alert",
      message: alert,
      phone: process.env.PREORDER_ALERT_PHONE || process.env.LOW_STOCK_ALERT_PHONE,
      orderId: null,
      dedupExtra: { line: orderItemId, to: toStatus },
    });
  }

  if (customerResult) return report(customerResult);
  return { status: "not_required", reason: "This status change has no customer message of its own." };
}

async function notifyAfterTrackingSave(
  session: Awaited<ReturnType<typeof getSupabaseServerClient>>,
  orderItemId: string,
  result: Record<string, unknown> | null,
): Promise<NotificationReport> {
  const changed = result?.changed === true;
  const fields = (result?.changes ?? {}) as Record<string, unknown>;
  const numberStored =
    (typeof fields.supplier_tracking_number === "string" && fields.supplier_tracking_number.length > 0) ||
    (typeof fields.speedaf_tracking_number === "string" && fields.speedaf_tracking_number.length > 0);

  // Nothing new was stored: no customer message, no alert. A repeated save of the same
  // numbers must not become a repeated message.
  if (!changed || !numberStored) {
    return { status: "not_required", reason: "No new tracking number was stored, so no message was attempted." };
  }

  const admin = getSupabaseAdminClient();
  if (!admin) return unavailable("Notification service is not configured (SUPABASE_SERVICE_ROLE_KEY missing).");

  const facts = await loadLineFacts(session, orderItemId);
  if (!facts?.orderId) return unavailable("The line could not be re-read after the save; nothing was sent.");

  const customerResult = await sendPreorderNotification(admin, {
    kind: "preorder_tracking_update",
    message: buildPreorderCustomerMessage("tracking_available", facts),
    phone: facts.phone,
    orderId: facts.orderId,
    dedupExtra: { line: orderItemId },
  });

  const channel =
    typeof fields.speedaf_tracking_number === "string" && fields.speedaf_tracking_number ? "Speedaf" : "supplier";
  const trackingNumber =
    (typeof fields.speedaf_tracking_number === "string" && fields.speedaf_tracking_number) ||
    (typeof fields.supplier_tracking_number === "string" && fields.supplier_tracking_number) ||
    null;

  const alerts: string[] = [];
  const addedAlert = buildPreorderAdminAlert("tracking_added", {
    trackingCode: facts.trackingCode,
    productName: facts.productName,
    trackingNumber,
    trackingChannel: channel === "Speedaf" ? "Speedaf" : "supplier",
  });
  if (addedAlert) alerts.push(addedAlert);
  if (customerResult.status === "failed") {
    const failedAlert = buildPreorderAdminAlert("notification_failed", {
      trackingCode: facts.trackingCode,
      reason: customerResult.reason,
    });
    if (failedAlert) alerts.push(failedAlert);
  }

  for (const alert of alerts) {
    await sendPreorderNotification(admin, {
      kind: "preorder_admin_alert",
      message: alert,
      phone: process.env.PREORDER_ALERT_PHONE || process.env.LOW_STOCK_ALERT_PHONE,
      orderId: null,
      dedupExtra: { line: orderItemId, tracking: trackingNumber ?? "number" },
    });
  }

  return report(customerResult);
}

/** "Threshold reached: 5/5 paid" — read from the counts view, never from the browser. */
async function thresholdCountLine(
  admin: NonNullable<Awaited<ReturnType<typeof getSupabaseAdminClient>>>,
  productId: string | null,
): Promise<{ confirmedCount: number | null; threshold: number | null }> {
  if (!productId) return { confirmedCount: null, threshold: null };
  const [countsResult, settingsResult] = await Promise.all([
    admin
      .from("nextvo_preorder_product_counts")
      .select("confirmed_paid_preorders")
      .eq("product_id", productId)
      .maybeSingle(),
    admin.from("nextvo_store_settings").select("key,value"),
  ]);
  if (countsResult.error || !countsResult.data) return { confirmedCount: null, threshold: null };
  const threshold = preorderThresholdFromRows(settingsResult.data ?? []);
  return { confirmedCount: Number(countsResult.data.confirmed_paid_preorders ?? 0), threshold };
}
