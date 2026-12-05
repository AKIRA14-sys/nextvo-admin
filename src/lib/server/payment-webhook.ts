import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Payment webhook verification.
 *
 * The ledger table `nextvo_verified_payments` existed but nothing could write to it,
 * and `orders.payment_status` is explicitly client-informed: a customer could claim
 * "paid" and the Admin had no way to tell. A signed provider callback is the only
 * trustworthy source, so verification lives here and nowhere else.
 *
 * Both providers sign with HMAC-SHA256 over the raw request body. Comparing digests
 * with timingSafeEqual avoids leaking the expected MAC byte-by-byte.
 */

export type PaymentProvider = "paystack" | "flutterwave";

export const PAYMENT_PROVIDERS: readonly PaymentProvider[] = ["paystack", "flutterwave"] as const;

export function isPaymentProvider(value: string): value is PaymentProvider {
  return (PAYMENT_PROVIDERS as readonly string[]).includes(value);
}

/** Header each provider uses for its HMAC signature. */
export const SIGNATURE_HEADER: Record<PaymentProvider, string> = {
  paystack: "x-paystack-signature",
  flutterwave: "verif-hash",
};

/**
 * Flutterwave documents a plain shared-secret comparison rather than an HMAC, so the
 * two are kept distinct instead of pretending they are the same scheme.
 */
export function verifyPaystackSignature(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return constantTimeEquals(expected, signature.trim().toLowerCase());
}

export function verifyFlutterwaveSignature(signature: string | null, secret: string): boolean {
  if (!signature || !secret) return false;
  return constantTimeEquals(secret, signature.trim());
}

function constantTimeEquals(expected: string, received: string) {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  // timingSafeEqual throws on length mismatch, which would itself leak the length.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type NormalizedPayment = {
  provider: PaymentProvider;
  eventId: string;
  eventType: string;
  /** Provider's own transaction id; the idempotency key together with provider. */
  reference: string;
  /** Order this payment is for, resolved from the provider's metadata. */
  orderId: string | null;
  amount: number;
  currency: string;
  method: string;
  /** Only this reaches `verified`; everything else is recorded but never counted. */
  succeeded: boolean;
  paidAt: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
}

/**
 * The order id travels in provider metadata, set when the storefront initialises the
 * payment. Anything that is not a UUID is treated as absent rather than passed on.
 */
function orderIdFrom(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    const value = str(candidate);
    if (value && UUID.test(value)) return value;
  }
  return null;
}

/**
 * Paystack sends one event per `event` field. `charge.success` is the only one that
 * means money settled; a failed or reversed charge must be recorded without the
 * verified ledger row that dashboard revenue sums.
 */
export function normalizePaystackEvent(payload: unknown): NormalizedPayment | null {
  const body = asRecord(payload);
  const event = str(body.event);
  const data = asRecord(body.data);
  const reference = str(data.reference);
  if (!event || !reference) return null;

  const metadata = asRecord(data.metadata);
  // Paystack amounts are in the currency's minor unit (kobo for NGN).
  const minor = num(data.amount);
  const amount = minor === null ? 0 : minor / 100;

  return {
    provider: "paystack",
    // Paystack has no event id; the transaction id plus event type is stable across
    // retries, which is what idempotency actually needs.
    eventId: `${str(data.id) ?? reference}:${event}`,
    eventType: event,
    reference,
    orderId: orderIdFrom(metadata.order_id, metadata.orderId, data.reference),
    amount,
    currency: (str(data.currency) ?? "NGN").toUpperCase(),
    method: str(asRecord(data.authorization).channel) ?? "Paystack",
    succeeded: event === "charge.success" && str(data.status) === "success",
    paidAt: str(data.paid_at) ?? str(data.paidAt),
  };
}

/**
 * Flutterwave uses `charge.completed` for both success and failure, so the status
 * field decides. Amounts are major units here, not minor.
 */
export function normalizeFlutterwaveEvent(payload: unknown): NormalizedPayment | null {
  const body = asRecord(payload);
  const data = asRecord(body.data);
  const reference = str(data.tx_ref) ?? str(data.id);
  if (!reference) return null;

  const status = (str(data.status) ?? "").toLowerCase();
  const eventType = str(body.event) ?? str(body["event.type"]) ?? "charge.completed";
  const amount = num(data.amount) ?? 0;

  return {
    provider: "flutterwave",
    eventId: `${str(data.id) ?? reference}:${eventType}`,
    eventType,
    reference,
    orderId: orderIdFrom(data.meta && asRecord(data.meta).order_id, data.meta && asRecord(data.meta).orderId),
    amount,
    currency: (str(data.currency) ?? "NGN").toUpperCase(),
    method: str(data.payment_type) ?? "Flutterwave",
    succeeded: status === "successful",
    paidAt: str(data.created_at),
  };
}

export function normalizePaymentEvent(provider: PaymentProvider, payload: unknown): NormalizedPayment | null {
  return provider === "paystack" ? normalizePaystackEvent(payload) : normalizeFlutterwaveEvent(payload);
}

/** Ledger `status` for a normalized event, matching the table's check constraint. */
export function ledgerStatus(event: NormalizedPayment): "verified" | "failed" {
  return event.succeeded ? "verified" : "failed";
}

/** Fulfilment state a successful payment should move an order to. */
export function orderStatusForPayment(current: string): string {
  // Never walk a shipped or delivered order backwards because a webhook arrived late.
  return ["shipped", "delivered", "cancelled"].includes(current) ? current : "confirmed";
}
