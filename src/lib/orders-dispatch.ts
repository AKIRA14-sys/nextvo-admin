/**
 * Order dispatch helpers: payment badges, balance links, rider messages.
 *
 * All Naira. No supplier/source fields are read or rendered anywhere in this module —
 * the Admin shows the customer-facing price, shipping, commitment fee and balance only.
 */

export type PaymentStatus = "unpaid" | "pending" | "commitment_paid" | "paid" | "failed" | "refunded" | "cancelled";

export type PaymentPlan = "pay_now" | "pay_on_delivery";

export type PaymentBadge = {
  label: string;
  tone: "green" | "amber" | "red" | "neutral";
  /** True when money is still owed on delivery; the packer must collect it. */
  collectOnDelivery: boolean;
};

const BADGES: Record<PaymentStatus, PaymentBadge> = {
  unpaid: { label: "Unpaid", tone: "red", collectOnDelivery: false },
  pending: { label: "Payment pending", tone: "amber", collectOnDelivery: false },
  commitment_paid: {
    label: "POD Commitment Paid — Collect Balance on Delivery",
    tone: "amber",
    collectOnDelivery: true,
  },
  paid: { label: "Paid in full", tone: "green", collectOnDelivery: false },
  failed: { label: "Payment failed", tone: "red", collectOnDelivery: false },
  refunded: { label: "Refunded", tone: "neutral", collectOnDelivery: false },
  cancelled: { label: "Cancelled", tone: "neutral", collectOnDelivery: false },
};

/** Unknown statuses must never render as "paid", so they fall back to a neutral badge. */
export function paymentBadge(status: string | null | undefined): PaymentBadge {
  return (
    BADGES[(status ?? "") as PaymentStatus] ?? {
      label: "Unknown payment state",
      tone: "neutral",
      collectOnDelivery: false,
    }
  );
}

export function paymentPlanLabel(plan: string | null | undefined): string {
  return plan === "pay_on_delivery" ? "Pay on Delivery" : "Pay Now";
}

export type MoneyBreakdown = {
  subtotal: number;
  shipping: number;
  total: number;
  commitment: number;
  paid: number;
  balanceDue: number;
};

/**
 * Reads the stored money columns. The balance is taken from the database rather than
 * recomputed: the storefront's RPC owns that arithmetic (commitment fee is capped at the
 * total, shipping may be zero under the promo), and a second implementation here would
 * eventually disagree with the amount a rider is asked to collect.
 */
export function moneyBreakdown(order: {
  subtotal_amount_ngn?: number | null;
  shipping_fee_ngn?: number | null;
  total_amount_ngn?: number | null;
  commitment_fee_ngn?: number | null;
  amount_paid_ngn?: number | null;
  balance_due_ngn?: number | null;
}): MoneyBreakdown {
  const num = (value: number | null | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    subtotal: num(order.subtotal_amount_ngn),
    shipping: num(order.shipping_fee_ngn),
    total: num(order.total_amount_ngn),
    commitment: num(order.commitment_fee_ngn),
    paid: num(order.amount_paid_ngn),
    balanceDue: num(order.balance_due_ngn),
  };
}

/**
 * The storefront origin, normalised. Defaults to the live shop rather than throwing, so
 * a missing env var in a preview deployment produces a working (if wrong-host) link
 * instead of a broken QR code on the packing slip.
 */
export function storefrontOrigin(raw: string | undefined | null): string {
  const value = (raw ?? "").trim() || "https://nextvo-shop.vercel.app";
  return value.replace(/\/+$/, "");
}

export function balanceLink(origin: string, token: string): string {
  return `${storefrontOrigin(origin)}/pay-balance/${encodeURIComponent(token)}`;
}

/** `?rider=1` is the printable rider slip variant on the storefront. */
export function riderSlipLink(origin: string, token: string): string {
  return `${balanceLink(origin, token)}?rider=1`;
}

/**
 * The rider slip and the customer link contain a bearer token that pays off an order.
 * It must never be logged, and the Admin must not append anything to it.
 */
export function safeBalanceToken(token: string | null | undefined): string | null {
  const value = (token ?? "").trim();
  return /^pod_[0-9a-f]{32}$/.test(value) ? value : null;
}

/** The prefilled WhatsApp message a packer sends with the pre-dispatch video. */
export function preDispatchVideoMessage(customerName: string, trackingCode: string): string {
  const name = customerName.trim().split(/\s+/)[0] || "there";
  return `Hello ${name}, here is the live test & packing video for your NEXTVO order ${trackingCode}!`;
}

/** The message that carries a balance link. Kept separate so it can be reviewed before sending. */
export function balanceLinkMessage(
  customerName: string,
  trackingCode: string,
  link: string,
  amountDue: number,
): string {
  const name = customerName.trim().split(/\s+/)[0] || "there";
  const amount = Number.isFinite(amountDue) ? amountDue.toFixed(2) : "0.00";
  return `Hello ${name}, your NEXTVO order ${trackingCode} is on the way. The balance due is ₦${amount}. Pay securely here: ${link}`;
}

export type PackingAlert = { text: string; kind: "gift" | "free-delivery" | "collect" };

/**
 * What the packer must physically do differently, derived from promo and payment state.
 * These are the mistakes that cost real money: a missing gift, or a rider arriving
 * without the balance amount.
 */
export function packingAlerts(order: {
  promo_free_delivery_applied?: boolean | null;
  promo_gift_label?: string | null;
  payment_status?: string | null;
  payment_plan?: string | null;
  balance_due_ngn?: number | null;
}): PackingAlert[] {
  const alerts: PackingAlert[] = [];
  const gift = (order.promo_gift_label ?? "").trim();
  if (gift) alerts.push({ text: `🎁 PACK BONUS GIFT: ${gift}`, kind: "gift" });
  if (order.promo_free_delivery_applied) {
    alerts.push({
      text: "🚚 Promo free Ibadan delivery was applied — do not collect a delivery fee",
      kind: "free-delivery",
    });
  }
  const balance = typeof order.balance_due_ngn === "number" ? order.balance_due_ngn : 0;
  if (order.payment_plan === "pay_on_delivery" && balance > 0) {
    alerts.push({
      text: `💰 COLLECT ₦${balance.toFixed(2)} BALANCE ON DELIVERY (rider verifies PIN before handover)`,
      kind: "collect",
    });
  }
  return alerts;
}

/** PIN entry is compared as text: leading zeros are significant. */
export function isValidDeliveryPin(pin: string | null | undefined): boolean {
  return /^\d{4}$/.test((pin ?? "").trim());
}

/**
 * Blocking reasons for marking an order shipped, surfaced before the save attempt.
 * Mirrors nextvo_admin_dispatch_order() so the message is the same either way.
 */
export function dispatchBlocker(riderName: string | null | undefined, status: string): string | null {
  if (status === "shipped" && !(riderName ?? "").trim()) {
    return "Assign a rider name before marking this order shipped.";
  }
  return null;
}
