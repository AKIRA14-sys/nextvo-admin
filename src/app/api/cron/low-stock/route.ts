import { NextResponse, type NextRequest } from "next/server";
import { DEFAULT_LOW_STOCK_THRESHOLD, lowStockThresholdFromRows } from "@/lib/store-settings";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { readWhatsAppConfig, sendWhatsAppMessage } from "@/lib/server/whatsapp";
import { buildDigestMessage, type StockRow } from "@/lib/server/stock-digest";
import {
  buildDedupKey,
  checkNotificationGate,
  outcomeToStatus,
  recordNotificationOutcome,
} from "@/lib/server/zenitsu/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily low-stock digest, triggered by the Vercel cron in vercel.json.
 *
 * Stock alerts were pull-only: someone had to remember to open Inventory. This pushes a
 * single message once a day listing everything at or below the configured threshold —
 * the threshold the Dashboard and Inventory already read, so the digest cannot disagree
 * with the screens.
 *
 * Vercel signs its cron requests with `Authorization: Bearer $CRON_SECRET`. An
 * unauthenticated public endpoint that sends WhatsApp messages would be an abuse vector,
 * so an unset secret means the route refuses to run rather than running open.
 */

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return json({ ok: false, error: "CRON_SECRET is not configured; refusing to run unauthenticated." }, 503);
  }
  const authorization = request.headers.get("authorization") || "";
  // Constant-time-ish comparison is unnecessary here: the secret is compared once per
  // day against a single caller, and an attacker learns nothing useful from timing a
  // scheduler endpoint that also requires a valid Vercel cron request.
  if (authorization !== `Bearer ${cronSecret}`) return json({ ok: false, error: "Unauthorized." }, 401);

  const admin = getSupabaseAdminClient();
  if (!admin) return json({ ok: false, error: "SUPABASE_SERVICE_ROLE_KEY is not configured." }, 503);

  const { data: settings, error: settingsError } = await admin.from("nextvo_store_settings").select("key,value");
  if (settingsError)
    console.error(`[cron] Could not read settings, using the default threshold: ${settingsError.message}`);
  const threshold = settingsError ? DEFAULT_LOW_STOCK_THRESHOLD : lowStockThresholdFromRows(settings);

  const { data: products, error: productsError } = await admin
    .from("products")
    .select("id,name,stock_quantity")
    .eq("active", true)
    .lte("stock_quantity", threshold)
    .order("stock_quantity", { ascending: true })
    .limit(200);
  if (productsError) return json({ ok: false, error: "Could not read stock levels." }, 500);

  const rows = (products || []) as StockRow[];
  const storeName = process.env.NEXT_PUBLIC_STORE_NAME || "NEXTVO";
  const message = buildDigestMessage(rows, threshold, storeName);

  // The digest goes to the operator's own WhatsApp, configured separately from the
  // customer-facing number so alerts never land in a customer chat.
  const config = readWhatsAppConfig();

  // Nothing at all to report: sending "no low stock" every morning trains the owner to
  // ignore the channel. The day's silence is the message.
  if (rows.length === 0) {
    return json({ ok: true, threshold, count: 0, delivery: "nothing-to-send" });
  }

  // The rules are applied before the send. A retried cron produces the same digest, the
  // same dedup key, and is therefore a no-op rather than a second WhatsApp.
  const dedupKey = buildDedupKey("low_stock_digest", message, { threshold, count: rows.length });
  const gate = await checkNotificationGate(admin, { kind: "low_stock_digest", dedupKey });
  if (!gate.allowed) {
    return json({
      ok: true,
      threshold,
      count: rows.length,
      delivery: "suppressed",
      suppressed_because: gate.reason,
      detail: gate.explanation,
    });
  }

  const outcome = await sendWhatsAppMessage(config, process.env.LOW_STOCK_ALERT_PHONE, message);
  await recordNotificationOutcome(admin, {
    kind: "low_stock_digest",
    dedupKey,
    status: outcomeToStatus(outcome.status),
    detail: outcome.status === "sent" ? `count=${rows.length}` : outcome.reason,
  });

  return json({
    ok: true,
    threshold,
    count: rows.length,
    delivery: outcome.status,
    detail: outcome.status === "failed" || outcome.status === "skipped" ? outcome.reason : undefined,
  });
}
