/**
 * Delivering a pre-order message through the governed path.
 *
 * Every send — from an admin's status change or from a cron — goes through the same
 * four steps, in this order:
 *
 *   1. the message must already exist (a null message is never replaced with a
 *      placeholder; the caller built it from real facts or did not build it at all),
 *   2. the database gate decides (rule enabled, no duplicate, quiet hours, daily cap,
 *      minimum gap) and records its own refusals against the order,
 *   3. WhatsApp is asked, and its answer is the only thing that may be reported as a
 *      delivery — "sent" here means Meta accepted the request, nothing more,
 *   4. the outcome is recorded against the order so the order's history shows it.
 *
 * With no WhatsApp configuration the result is `skipped`, not `sent` and not `failed`:
 * nothing was attempted, and pretending otherwise would either fake a delivery or fake
 * an outage.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { maskPhone } from "@/lib/phone";
import { readWhatsAppConfig, sendWhatsAppMessage, WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS } from "@/lib/server/whatsapp";
import {
  buildDedupKey,
  checkNotificationGate,
  outcomeToStatus,
  recordNotificationOutcome,
} from "@/lib/server/zenitsu/notifications";
import type { PreorderNotificationKind } from "@/lib/server/preorder-notifications";

export type PreorderSendResult = {
  /** `sent` only when the provider accepted the request. */
  status: "sent" | "failed" | "suppressed" | "skipped";
  /** Plain-language truth about what happened, safe to show or log. */
  reason: string;
  /** Masked recipient, when one was attempted. */
  recipient: string | null;
};

type Logger = { error: (message: string) => void };
const DEFAULT_LOGGER: Logger = { error: (message) => console.error(message) };

/**
 * Sends one pre-order notification and records the truth about it.
 *
 * The gate is asked before the provider and the outcome is recorded after it, so a
 * retried cron with the same content is a no-op and a provider rejection lands in the
 * order's communication history rather than only in a server log.
 */
export async function sendPreorderNotification(
  supabase: SupabaseClient,
  options: {
    kind: PreorderNotificationKind;
    /** Built by buildPreorderCustomerMessage / buildPreorderAdminAlert. Null = do not send. */
    message: string | null;
    phone: string | null | undefined;
    /** Links the log rows to the order, so its history page shows them. */
    orderId?: string | null;
    /** Extra content for the dedup key — the per-order or per-day identity. */
    dedupExtra?: Record<string, string | number>;
    logger?: Logger;
  },
): Promise<PreorderSendResult> {
  const logger = options.logger ?? DEFAULT_LOGGER;
  const message = options.message?.trim();
  if (!message) {
    return {
      status: "skipped",
      reason: "A required fact was missing, so no message was built. Nothing was sent.",
      recipient: null,
    };
  }

  const dedupKey = buildDedupKey(options.kind, message, options.dedupExtra);
  const gate = await checkNotificationGate(supabase, {
    kind: options.kind,
    dedupKey,
    logger,
    orderId: options.orderId ?? null,
  });

  // A refusal is already written by the gate itself, against the order when one was
  // given — there is nothing to add here but the honest answer to the caller.
  if (!gate.allowed) {
    return { status: "suppressed", reason: gate.explanation, recipient: null };
  }

  const config = readWhatsAppConfig();
  if (!config) {
    return { status: "skipped", reason: WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS, recipient: null };
  }

  const outcome = await sendWhatsAppMessage(config, options.phone, message);
  if (outcome.status === "skipped") {
    // The provider was configured but the recipient was unusable — nothing left the
    // building, so there is no provider response to record; the caller is told.
    return { status: "skipped", reason: outcome.reason, recipient: null };
  }

  await recordNotificationOutcome(supabase, {
    kind: options.kind,
    dedupKey,
    status: outcomeToStatus(outcome.status),
    detail: outcome.status === "sent" ? undefined : outcome.reason,
    logger,
    orderId: options.orderId ?? null,
    channel: "whatsapp",
  });

  if (outcome.status === "sent") {
    return { status: "sent", reason: "Accepted by WhatsApp.", recipient: outcome.recipient };
  }
  return { status: "failed", reason: outcome.reason, recipient: outcome.recipient };
}

/** Masked recipient for a phone number, for callers that log their own lines. */
export function maskedRecipient(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const masked = maskPhone(phone);
  return masked || null;
}
