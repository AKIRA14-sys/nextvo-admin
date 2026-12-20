import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { buildPreorderCustomerMessage, type PreorderMessageFacts } from "@/lib/server/preorder-notifications";
import { sendPreorderNotification } from "@/lib/server/preorder-notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The five-day transit update, triggered by the Vercel cron in vercel.json.
 *
 * Eligible: a pre-order line whose status is one of the moving states (in transit from
 * China, arrived in Nigeria, with Speedaf, out for delivery) and whose last sent update
 * is older than five days — or which has never had one. Delivered, cancelled and
 * refunded lines are not in that list, so the process stops by construction rather than
 * by remembering to stop.
 *
 * Two independent guards keep it idempotent: `last_transit_update_sent_at` on the line
 * (a retried invocation five seconds later sees the stamp) and the gate's dedup key over
 * the message content (a retried invocation that raced the stamp sees the sent row). A
 * line without a customer phone is skipped without contacting the provider at all —
 * there is no attempt to record when there was never an address to attempt.
 */

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/** The moving states. Terminal states are absent on purpose. */
const MOVING_STATUSES = ["in_transit_from_china", "arrived_in_nigeria", "with_speedaf", "out_for_delivery"] as const;

const UPDATE_INTERVAL_DAYS = 5;
const SCAN_LIMIT = 200;

type LineRow = {
  order_item_id: string;
  order_id: string;
  status: string;
  estimated_delivery_date: string | null;
  order: { tracking_code: string; customer_name: string; customer_phone: string | null } | null;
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

  const cutoff = new Date(Date.now() - UPDATE_INTERVAL_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const [linesResult, statusesResult] = await Promise.all([
    admin
      .from("nextvo_order_item_fulfilment")
      .select(
        "order_item_id,order_id,status,estimated_delivery_date,order:orders!inner(tracking_code,customer_name,customer_phone)",
      )
      .in("status", [...MOVING_STATUSES])
      .or(`last_transit_update_sent_at.is.null,last_transit_update_sent_at.lte.${cutoff}`)
      .order("updated_at", { ascending: true })
      .limit(SCAN_LIMIT),
    admin.from("nextvo_preorder_statuses").select("code,label"),
  ]);

  if (linesResult.error)
    return json({ ok: false, error: `Could not read pre-order lines: ${linesResult.error.message}` }, 500);
  if (statusesResult.error)
    return json({ ok: false, error: `Could not read status labels: ${statusesResult.error.message}` }, 500);

  const labelByCode = new Map(
    ((statusesResult.data ?? []) as { code: string; label: string }[]).map((row) => [row.code, row.label]),
  );
  const lines = (linesResult.data ?? []) as unknown as LineRow[];

  let sent = 0;
  let failed = 0;
  let suppressed = 0;
  let skipped = 0;

  for (const line of lines) {
    const phone = line.order?.customer_phone;
    if (!line.order || !phone) {
      skipped += 1;
      continue;
    }

    const facts: PreorderMessageFacts = {
      trackingCode: line.order.tracking_code,
      customerName: line.order.customer_name,
      estimatedDeliveryDate: line.estimated_delivery_date,
      statusLabel: labelByCode.get(line.status) ?? line.status,
    };
    const message = buildPreorderCustomerMessage("transit_update", facts);

    const result = await sendPreorderNotification(admin, {
      kind: "preorder_transit_update",
      message,
      phone,
      orderId: line.order_id,
      // The day is part of the key: the same line updates again only after the interval,
      // and a same-day retry collapses onto the row the first attempt wrote.
      dedupExtra: { line: line.order_item_id, day: new Date().toISOString().slice(0, 10) },
    });

    if (result.status === "sent") {
      sent += 1;
      const { error } = await admin
        .from("nextvo_order_item_fulfilment")
        .update({ last_transit_update_sent_at: new Date().toISOString() })
        .eq("order_item_id", line.order_item_id);
      if (error) console.error(`[cron/preorder-transit] Could not stamp ${line.order_item_id}: ${error.message}`);
    } else if (result.status === "failed") {
      failed += 1;
    } else if (result.status === "suppressed") {
      suppressed += 1;
    } else {
      skipped += 1;
    }
  }

  return json({
    ok: true,
    eligible: lines.length,
    sent,
    failed,
    suppressed,
    skipped,
    interval_days: UPDATE_INTERVAL_DAYS,
    scan_limit: SCAN_LIMIT,
    capped: lines.length >= SCAN_LIMIT,
    // `sent` above means the provider accepted the request — the same wording the
    // notification log uses, and nothing more.
    note: "Counts are provider outcomes from this run; details are in nextvo_notification_log.",
  });
}
