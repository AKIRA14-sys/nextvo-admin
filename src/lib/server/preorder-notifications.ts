/**
 * Pre-order message text — the four customer templates and the admin alerts.
 *
 * Pure by design: every function takes the facts and returns the sentence, or `null`
 * when a fact the sentence needs does not exist. That `null` is the whole point — a
 * template that reads "Tracking Number: [TRACKING]" must not be assembled from an empty
 * string, and an estimate must never be invented to fill a blank. Nothing in this file
 * talks to a network, a database or a clock, so the wording is testable as data.
 *
 * Delivery is elsewhere (src/lib/server/preorder-notify.ts), behind the notification
 * gate, and only ever reports what the provider actually confirmed.
 */

export type PreorderCustomerTemplate =
  "payment_confirmed" | "tracking_available" | "transit_update" | "arrived_nigeria";

/** The notification kinds this feature writes, matching nextvo_notification_rules. */
export const PREORDER_NOTIFICATION_KINDS = [
  "preorder_payment_confirmed",
  "preorder_tracking_update",
  "preorder_transit_update",
  "preorder_arrived_update",
  "preorder_admin_alert",
  "preorder_admin_digest",
] as const;

export type PreorderNotificationKind = (typeof PREORDER_NOTIFICATION_KINDS)[number];

/** Everything a customer template may use. Absent facts stay absent — never filled in. */
export type PreorderMessageFacts = {
  /** Order tracking code, e.g. "NVPRE0001". */
  trackingCode: string;
  /** Customer's first name; falls back to a neutral greeting. */
  customerName?: string | null;
  productName?: string | null;
  quantity?: number | null;
  /** The delivery window captured at purchase (14–25 by default). */
  deliveryMinDays?: number | null;
  deliveryMaxDays?: number | null;
  /** Real stored dates and numbers only. */
  estimatedDeliveryDate?: string | null;
  actualDeliveryDate?: string | null;
  statusLabel?: string | null;
  supplierTrackingNumber?: string | null;
  supplierTrackingUrl?: string | null;
  speedafTrackingNumber?: string | null;
  speedafTrackingUrl?: string | null;
};

function firstName(name: string | null | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0];
  return first || "there";
}

function windowPhrase(facts: PreorderMessageFacts): string | null {
  if (facts.deliveryMinDays == null || facts.deliveryMaxDays == null) return null;
  return `${facts.deliveryMinDays}-${facts.deliveryMaxDays} days`;
}

/**
 * The delivery sentence, written only from stored dates.
 *
 * A real estimated date wins; the captured window is the fallback; with neither the
 * sentence is dropped entirely rather than padded with "soon".
 */
function deliverySentence(facts: PreorderMessageFacts): string {
  if (facts.estimatedDeliveryDate) return `Estimated delivery: ${facts.estimatedDeliveryDate}.`;
  const window = windowPhrase(facts);
  return window ? `Estimated delivery: ${window}.` : "";
}

/**
 * Builds one of the four customer templates, or returns null when a required fact is
 * missing. Callers must treat null as "do not send" — not as "send something similar".
 */
export function buildPreorderCustomerMessage(
  template: PreorderCustomerTemplate,
  facts: PreorderMessageFacts,
): string | null {
  const code = facts.trackingCode.trim();
  if (!code) return null;

  switch (template) {
    case "payment_confirmed": {
      // The brief's wording: thanks, the order, and the honest window.
      const window = windowPhrase(facts);
      if (!window) return null;
      const product = facts.productName?.trim();
      const quantity =
        facts.quantity && facts.quantity > 0 ? ` (${facts.quantity} × ${product})` : product ? ` (${product})` : "";
      return [
        `Hi ${firstName(facts.customerName)}! Thank you for your Pre-Order on NEXTVO!`,
        `Order ${code}${quantity} is confirmed and paid.`,
        `Estimated delivery: ${window}.`,
        `We will update you as it moves.`,
      ].join(" ");
    }

    case "tracking_available": {
      // Tracking may be supplier, Speedaf, or both. Without a single real number there
      // is no message — "Tracking Number: " with nothing after it is worse than silence.
      const supplier = facts.supplierTrackingNumber?.trim();
      const speedaf = facts.speedafTrackingNumber?.trim();
      if (!supplier && !speedaf) return null;

      const lines = [`Good news! Tracking is now available for your Pre-Order ${code}.`];
      // The brief's line, written from whatever number actually exists — the supplier's
      // when there is one, Speedaf's when that is all there is.
      lines.push(`Tracking Number: ${supplier ?? speedaf}.`);
      if (supplier && speedaf) lines.push(`Speedaf tracking: ${speedaf}.`);
      const url = facts.supplierTrackingUrl?.trim() || facts.speedafTrackingUrl?.trim();
      // A "Track here" line needs a real link; the number alone is still useful.
      if (url) lines.push(`Track here: ${url}`);
      const delivery = deliverySentence(facts);
      if (delivery) lines.push(delivery);
      return lines.join(" ");
    }

    case "transit_update": {
      const status = facts.statusLabel?.trim();
      if (!status) return null;
      const lines = [`Update on your Pre-Order ${code}:`, `Current status: ${status}.`];
      const delivery = deliverySentence(facts);
      if (delivery) lines.push(delivery);
      return lines.join(" ");
    }

    case "arrived_nigeria": {
      const lines = [
        `Update on your Pre-Order ${code}: it has arrived in Nigeria and is now with Speedaf for final delivery.`,
      ];
      if (facts.speedafTrackingNumber?.trim()) lines.push(`Speedaf tracking: ${facts.speedafTrackingNumber.trim()}.`);
      const delivery = deliverySentence(facts);
      if (delivery) lines.push(delivery);
      return lines.join(" ");
    }
  }
}

export type AdminAlertFacts = {
  trackingCode?: string | null;
  productName?: string | null;
  quantity?: number | null;
  confirmedCount?: number | null;
  threshold?: number | null;
  statusLabel?: string | null;
  trackingNumber?: string | null;
  trackingChannel?: "supplier" | "Speedaf" | null;
  reason?: string | null;
  waitingDays?: number | null;
  /** Pre-order products currently at or over the threshold (digest). */
  atThreshold?: { name: string; confirmed: number }[] | null;
  /** Pre-orders waiting to be placed for longer than the configured window (digest). */
  overdue?: { trackingCode: string; productName: string }[] | null;
  /** Orders currently delayed (digest). */
  delayed?: { trackingCode: string; productName: string; statusLabel: string }[] | null;
};

/**
 * Admin alerts. Same rule as the customer templates: a fact that is missing removes the
 * sentence, it does not get replaced with a placeholder.
 */
export function buildPreorderAdminAlert(
  alert:
    | "preorder_confirmed"
    | "threshold_reached"
    | "tracking_added"
    | "arrived_nigeria"
    | "delayed"
    | "notification_failed"
    | "daily_digest",
  facts: AdminAlertFacts,
): string | null {
  switch (alert) {
    case "preorder_confirmed": {
      if (!facts.trackingCode) return null;
      const product = facts.productName ? ` — ${facts.productName}${facts.quantity ? ` × ${facts.quantity}` : ""}` : "";
      const threshold =
        facts.confirmedCount != null && facts.threshold != null
          ? facts.confirmedCount >= facts.threshold
            ? ` Threshold reached: ${facts.confirmedCount}/${facts.threshold} paid.`
            : ` Paid pre-orders: ${facts.confirmedCount}/${facts.threshold}.`
          : "";
      return `New pre-order confirmed: ${facts.trackingCode}${product}.${threshold}`;
    }
    case "threshold_reached": {
      if (!facts.productName || facts.confirmedCount == null || facts.threshold == null) return null;
      return `Pre-order threshold reached: "${facts.productName}" has ${facts.confirmedCount} paid pre-orders (threshold ${facts.threshold}). Confirm physical arrival and enter the actual quantity to convert it to in-stock — the system will not do that for you.`;
    }
    case "tracking_added": {
      if (!facts.trackingCode || !facts.trackingNumber) return null;
      const channel = facts.trackingChannel ?? "supplier";
      return `Tracking added to ${facts.trackingCode}${facts.productName ? ` (${facts.productName})` : ""}: ${channel} ${facts.trackingNumber}.`;
    }
    case "arrived_nigeria": {
      if (!facts.trackingCode) return null;
      return `Pre-order ${facts.trackingCode}${facts.productName ? ` (${facts.productName})` : ""} has arrived in Nigeria and is with Speedaf for final delivery.`;
    }
    case "delayed": {
      if (!facts.trackingCode || !facts.statusLabel) return null;
      return `Pre-order ${facts.trackingCode}${facts.productName ? ` (${facts.productName})` : ""} is now marked delayed — it was ${facts.statusLabel}.`;
    }
    case "notification_failed": {
      if (!facts.trackingCode || !facts.reason) return null;
      return `A customer notification for ${facts.trackingCode} could not be delivered: ${facts.reason}`;
    }
    case "daily_digest": {
      const parts: string[] = [];
      if (facts.atThreshold?.length) {
        parts.push(
          `At threshold (convert after physical arrival): ${facts.atThreshold.map((row) => `${row.name} (${row.confirmed})`).join(", ")}.`,
        );
      }
      if (facts.overdue?.length) {
        // No per-item ages here: they change daily, and a digest whose wording changes
        // every day is a digest that fires every day. The window is stated once.
        parts.push(
          `Waiting to be ordered for longer than the configured window: ${facts.overdue.map((row) => `${row.trackingCode} ${row.productName}`).join(", ")}.`,
        );
      }
      if (facts.delayed?.length) {
        parts.push(
          `Delayed: ${facts.delayed.map((row) => `${row.trackingCode} ${row.productName} (${row.statusLabel})`).join(", ")}.`,
        );
      }
      if (parts.length === 0) return null;
      return `Pre-order watch:\n${parts.join("\n")}`;
    }
  }
}
