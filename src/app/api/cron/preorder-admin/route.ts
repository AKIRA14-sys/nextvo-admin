import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { notOrderedDaysFromRows, preorderThresholdFromRows, thresholdState } from "@/lib/preorder";
import { buildPreorderAdminAlert } from "@/lib/server/preorder-notifications";
import { sendPreorderNotification } from "@/lib/server/preorder-notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The daily pre-order watch for the owner, triggered by the Vercel cron in vercel.json.
 *
 * Three questions, one message, one gate:
 *
 *   * which products have reached the paid threshold (still unconverted — conversion
 *     needs a human to confirm physical arrival and type the real quantity),
 *   * which confirmed pre-orders have been waiting to be placed for longer than the
 *     configured window,
 *   * which lines are currently marked delayed.
 *
 * The message is built from the rows alone: if there is nothing to report the cron
 * sends nothing at all (silence is the answer), and if the set does not change the
 * dedup key does not change either, so yesterday's digest is not re-sent today. Quiet
 * hours, the daily cap and the minimum gap are the gate's decision, not this file's.
 */

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

const SCAN_LIMIT = 200;

type CountRow = { product_id: string; confirmed_paid_preorders: number };
type OverdueRow = {
  order_item_id: string;
  created_at: string;
  order: { tracking_code: string } | null;
  item: { product_name: string } | null;
};
type DelayedRow = {
  order_item_id: string;
  order: { tracking_code: string } | null;
  item: { product_name: string } | null;
};

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return json({ ok: false, error: "CRON_SECRET is not configured; refusing to run unauthenticated." }, 503);
  }
  const authorization = request.headers.get("authorization") || "";
  if (authorization !== `Bearer ${cronSecret}`) return json({ ok: false, error: "Unauthorized." }, 401);

  const admin = getSupabaseAdminClient();
  if (!admin) return json({ ok: false, error: "SUPABASE_SERVICE_ROLE_KEY is not configured." }, 503);

  const { data: settings, error: settingsError } = await admin.from("nextvo_store_settings").select("key,value");
  if (settingsError) console.error(`[cron/preorder-admin] Could not read settings: ${settingsError.message}`);
  const threshold = preorderThresholdFromRows(settings);
  const notOrderedDays = notOrderedDaysFromRows(settings);

  const overdueBefore = new Date(Date.now() - notOrderedDays * 24 * 60 * 60 * 1000).toISOString();

  const [countsResult, overdueResult, delayedResult] = await Promise.all([
    admin.from("nextvo_preorder_product_counts").select("product_id,confirmed_paid_preorders").limit(SCAN_LIMIT),
    admin
      .from("nextvo_order_item_fulfilment")
      .select("order_item_id,created_at,order:orders!inner(tracking_code),item:order_items!inner(product_name)")
      .eq("status", "waiting_to_order")
      .lt("created_at", overdueBefore)
      .order("created_at", { ascending: true })
      .limit(SCAN_LIMIT),
    admin
      .from("nextvo_order_item_fulfilment")
      .select("order_item_id,order:orders!inner(tracking_code),item:order_items!inner(product_name)")
      .eq("status", "delayed")
      .order("updated_at", { ascending: true })
      .limit(SCAN_LIMIT),
  ]);

  if (countsResult.error || overdueResult.error || delayedResult.error) {
    const failure = countsResult.error || overdueResult.error || delayedResult.error;
    return json({ ok: false, error: `Could not read pre-order state: ${failure?.message}` }, 500);
  }

  const countRows = (countsResult.data ?? []) as CountRow[];
  const atThreshold = countRows.filter((row) => thresholdState(row.confirmed_paid_preorders, threshold) === "reached");

  let productNames: Record<string, string> = {};
  if (atThreshold.length > 0) {
    const { data: products, error } = await admin
      .from("products")
      .select("id,name")
      .in(
        "id",
        atThreshold.map((row) => row.product_id),
      )
      .limit(SCAN_LIMIT);
    if (error) {
      // The counts are real; only the names are missing. Reporting the ids is honest and
      // still actionable — a product id can be looked up, an invented name cannot.
      console.error(`[cron/preorder-admin] Could not read product names: ${error.message}`);
    } else {
      productNames = Object.fromEntries(
        ((products ?? []) as { id: string; name: string }[]).map((row) => [row.id, row.name]),
      );
    }
  }

  const message = buildPreorderAdminAlert("daily_digest", {
    atThreshold: atThreshold.map((row) => ({
      name: productNames[row.product_id] ?? `product ${row.product_id}`,
      confirmed: row.confirmed_paid_preorders,
    })),
    overdue: ((overdueResult.data ?? []) as unknown as OverdueRow[]).map((row) => ({
      trackingCode: row.order?.tracking_code ?? "unknown order",
      productName: row.item?.product_name ?? "unknown product",
    })),
    delayed: ((delayedResult.data ?? []) as unknown as DelayedRow[]).map((row) => ({
      trackingCode: row.order?.tracking_code ?? "unknown order",
      productName: row.item?.product_name ?? "unknown product",
      statusLabel: "delayed",
    })),
  });

  if (!message) {
    return json({ ok: true, delivery: "nothing-to-send", threshold, not_ordered_days: notOrderedDays });
  }

  // The operator's own number, same convention as the low-stock and briefing digests:
  // PREORDER_ALERT_PHONE when set, otherwise the shared alert number. With neither the
  // result is `skipped` and says why — never `sent`.
  const operatorPhone = process.env.PREORDER_ALERT_PHONE || process.env.LOW_STOCK_ALERT_PHONE;

  const result = await sendPreorderNotification(admin, {
    kind: "preorder_admin_digest",
    message,
    phone: operatorPhone,
    orderId: null,
    dedupExtra: { threshold, window: notOrderedDays },
  });

  return json({
    ok: true,
    delivery: result.status,
    detail: result.status === "sent" ? undefined : result.reason,
    threshold,
    not_ordered_days: notOrderedDays,
    at_threshold: atThreshold.length,
    overdue: (overdueResult.data ?? []).length,
    delayed: (delayedResult.data ?? []).length,
  });
}
