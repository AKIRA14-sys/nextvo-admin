import { NextResponse, type NextRequest } from "next/server";
import { BodyLimitError, assertDeclaredSize, readBoundedBytes } from "@/lib/server/bounded-body";
import {
  SIGNATURE_HEADER,
  isPaymentProvider,
  ledgerStatus,
  normalizePaymentEvent,
  orderStatusForPayment,
  verifyFlutterwaveSignature,
  verifyPaystackSignature,
} from "@/lib/server/payment-webhook";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Payment provider webhook.
 *
 * This is the only writer of "money actually arrived". The storefront's
 * `orders.payment_status` is customer-reportable, so it was never proof; the verified
 * ledger is what the payments page and dashboard revenue read.
 *
 * Deliberate constraints:
 * - The signature covers the raw bytes, so the body is read as bytes and parsed here;
 *   re-serialising would invalidate every legitimate callback.
 * - Idempotent by (provider, event id): providers retry, and a retry must not
 *   double-count revenue or re-send a receipt.
 * - Every other outcome is 2xx once the signature is valid. A non-2xx makes providers
 *   retry for hours and can disable the endpoint, and retrying cannot fix a missing
 *   order.
 * - Uses the service-role key because the caller is a payment provider, not an admin.
 *   That key is server-only and never reaches the browser.
 */

const maxBodyBytes = 64 * 1024; // Webhook payloads are small; 64 KB is generous.
const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

export async function POST(request: NextRequest, context: { params: Promise<{ provider: string }> }) {
  const { provider } = await context.params;
  if (!isPaymentProvider(provider)) return json({ ok: false, error: "Unknown payment provider." }, 404);

  const secret = provider === "paystack" ? process.env.PAYSTACK_SECRET_KEY : process.env.FLUTTERWAVE_SECRET_HASH;

  // Fail closed. An unset secret must never mean "accept anything": that would let
  // anyone mark any order as paid.
  if (!secret) {
    console.error(`[payments] ${provider} webhook received but its secret is not configured.`);
    return json({ ok: false, error: "Webhook is not configured." }, 503);
  }

  let raw: string;
  try {
    assertDeclaredSize(request.headers.get("content-length"), maxBodyBytes);
    raw = new TextDecoder().decode(await readBoundedBytes(request.body, maxBodyBytes));
  } catch (caught) {
    if (caught instanceof BodyLimitError) return json({ ok: false, error: caught.message }, caught.status);
    return json({ ok: false, error: "Could not read the request body." }, 400);
  }

  const signature = request.headers.get(SIGNATURE_HEADER[provider]);
  const valid =
    provider === "paystack"
      ? verifyPaystackSignature(raw, signature, secret)
      : verifyFlutterwaveSignature(signature, secret);
  if (!valid) return json({ ok: false, error: "Invalid signature." }, 401);

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "Invalid JSON." }, 400);
  }

  const event = normalizePaymentEvent(provider, payload);
  // Acknowledged, not retried: a payload this endpoint cannot read will not become
  // readable on the next attempt.
  if (!event) return json({ ok: true, ignored: "unrecognised payload" });

  const admin = getSupabaseAdminClient();
  if (!admin) {
    console.error("[payments] Webhook needs SUPABASE_SERVICE_ROLE_KEY to write the ledger.");
    return json({ ok: false, error: "Server is not configured to record payments." }, 503);
  }

  // Claim the event before acting. A duplicate insert means this exact event already
  // ran, so the response is a no-op rather than a second ledger row.
  const { error: claimError } = await admin
    .from("nextvo_payment_events")
    .insert({ provider: event.provider, event_id: event.eventId, event_type: event.eventType });
  if (claimError) {
    if (claimError.code === "23505") return json({ ok: true, duplicate: true });
    console.error(`[payments] Could not claim ${provider} event: ${claimError.message}`);
    return json({ ok: false, error: "Could not record the event." }, 500);
  }

  if (!event.orderId) {
    return json({ ok: true, ignored: "no order id in metadata" });
  }

  const { data: order, error: orderError } = await admin
    .from("orders")
    .select("id,status,total_amount_ngn")
    .eq("id", event.orderId)
    .maybeSingle();
  if (orderError) {
    console.error(`[payments] Could not read order for ${provider} event: ${orderError.message}`);
    return json({ ok: false, error: "Could not read the order." }, 500);
  }
  if (!order) return json({ ok: true, ignored: "order not found" });

  const { error: ledgerError } = await admin.from("nextvo_verified_payments").upsert(
    {
      provider: event.provider,
      payment_reference: event.reference,
      order_id: event.orderId,
      amount: event.amount,
      currency_code: event.currency,
      payment_method: event.method,
      status: ledgerStatus(event),
      verified_at: event.succeeded ? (event.paidAt ?? new Date().toISOString()) : null,
    },
    { onConflict: "provider,payment_reference" },
  );
  if (ledgerError) {
    console.error(`[payments] Could not write the ledger: ${ledgerError.message}`);
    return json({ ok: false, error: "Could not record the payment." }, 500);
  }

  // An amount that does not match the order is recorded but not trusted: the payments
  // page surfaces the difference so a human decides, rather than silently confirming a
  // part payment as paid in full.
  const expected = Number(order.total_amount_ngn ?? 0);
  const amountMatches = Math.abs(expected - event.amount) < 0.01;
  if (!amountMatches) {
    console.warn(
      `[payments] ${provider} amount mismatch on order ${event.orderId}: expected ${expected}, received ${event.amount}.`,
    );
  }

  if (event.succeeded && amountMatches) {
    const nextStatus = orderStatusForPayment(String(order.status ?? ""));
    if (nextStatus !== order.status) {
      const { error: statusError } = await admin.from("orders").update({ status: nextStatus }).eq("id", event.orderId);
      if (statusError) console.error(`[payments] Could not update order status: ${statusError.message}`);
    }
  }

  return json({ ok: true, recorded: ledgerStatus(event), amountMatches });
}
