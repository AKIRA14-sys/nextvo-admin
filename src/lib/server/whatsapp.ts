/**
 * WhatsApp order notifications.
 *
 * Nigerian retail runs on WhatsApp, so status changes are only useful if they reach the
 * customer's chat. This module is deliberately pure: it builds the message and the
 * Graph API request, and reports exactly what it would do, so every branch is testable
 * without a network call or a Meta account.
 *
 * Wiring: the Admin calls POST /api/notify/order with the order id, the server reads the
 * order through the admin-guarded RPC and sends the WhatsApp template. With no
 * credentials configured the route returns `skipped` instead of failing, so the feature
 * is inert until it is switched on.
 */

import { maskPhone, normalizePhone } from "@/lib/phone";

export type WhatsAppConfig = {
  /** Meta WhatsApp Cloud API token. Server-only. */
  token: string;
  /** Phone number id from the Meta app, not the phone number itself. */
  phoneNumberId: string;
  /** Graph API version, for example v21.0. */
  apiVersion: string;
};

export const WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS =
  "WhatsApp is not configured (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID). Nothing was sent.";

export function readWhatsAppConfig(env: NodeJS.ProcessEnv = process.env): WhatsAppConfig | null {
  const token = env.WHATSAPP_TOKEN?.trim();
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (!token || !phoneNumberId) return null;
  return { token, phoneNumberId, apiVersion: env.WHATSAPP_API_VERSION?.trim() || "v21.0" };
}

export type OrderNotificationTemplate = "order_confirmed" | "order_shipped" | "order_delivered" | "payment_received";

export const NOTIFY_STATUSES: Readonly<Record<string, OrderNotificationTemplate>> = {
  confirmed: "order_confirmed",
  shipped: "order_shipped",
  delivered: "order_delivered",
};

export function templateForStatus(status: string): OrderNotificationTemplate | null {
  return NOTIFY_STATUSES[status] ?? null;
}

export type OrderForNotification = {
  tracking_code: string;
  customer_name: string;
  status: string;
  total_amount_ngn: number;
  payment_verified: boolean;
  items: { name: string; quantity: number }[];
};

/**
 * The plain-text fallback and the source of the template variables. Kept short: WhatsApp
 * templates are rejected above a small body budget, and a wall of text does not get read.
 */
export function buildOrderMessage(template: OrderNotificationTemplate, order: OrderForNotification): string {
  const first = order.customer_name.split(/\s+/)[0] || "there";
  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  const tracking = order.tracking_code;
  switch (template) {
    case "order_confirmed":
      return `Hi ${first}, your order ${tracking} is confirmed (${itemCount} item${itemCount === 1 ? "" : "s"}). We will message you when it ships.`;
    case "order_shipped":
      return `Hi ${first}, order ${tracking} has shipped. Keep this code for any questions.`;
    case "order_delivered":
      return `Hi ${first}, order ${tracking} was delivered. Thank you for shopping with us.`;
    case "payment_received":
      return order.payment_verified
        ? `Hi ${first}, we have received your payment for order ${tracking}. Thank you.`
        : `Hi ${first}, we are still waiting for payment on order ${tracking}.`;
  }
}

export type WhatsAppRequest = {
  url: string;
  headers: Record<string, string>;
  body: {
    messaging_product: "whatsapp";
    to: string;
    type: "text";
    /**
     * Plain text keeps this usable on a brand-new Meta app, which has no approved
     * templates yet. Template messages are required only for business-initiated
     * conversations outside a 24-hour customer service window; swapping in a
     * `type: "template"` body later does not change anything else in this module.
     */
    text: { preview_url: false; body: string };
  };
};

export function buildWhatsAppRequest(config: WhatsAppConfig, to: string, message: string): WhatsAppRequest {
  return {
    url: `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`,
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: { messaging_product: "whatsapp", to, type: "text", text: { preview_url: false, body: message } },
  };
}

export type SendOutcome =
  | { status: "skipped"; reason: string }
  | { status: "sent"; recipient: string }
  | { status: "failed"; reason: string; recipient: string | null };

/**
 * Sends one message. Returns an outcome instead of throwing: a notification failure must
 * never make a successful status change look like an error to the operator.
 */
export async function sendWhatsAppMessage(
  config: WhatsAppConfig | null,
  rawPhone: string | null | undefined,
  message: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SendOutcome> {
  if (!config) return { status: "skipped", reason: WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS };
  const to = normalizePhone(rawPhone);
  if (!to) return { status: "failed", reason: "Customer has no usable WhatsApp number.", recipient: null };
  const request = buildWhatsAppRequest(config, to, message);
  const recipient = maskPhone(to);
  try {
    const response = await fetchImpl(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      // Meta's error body can name the recipient; keep it out of logs and UI text.
      return { status: "failed", reason: `WhatsApp rejected the message (HTTP ${response.status}).`, recipient };
    }
    return { status: "sent", recipient };
  } catch (caught) {
    const reason = caught instanceof Error ? caught.message : "Unknown network error";
    return { status: "failed", reason: `Could not reach WhatsApp: ${reason}`, recipient };
  }
}
