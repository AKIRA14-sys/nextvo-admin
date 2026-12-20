import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

/**
 * Notification rules: whether a scheduled message may be sent, and a record that it was.
 *
 * The database owns the decision. `nextvo_notification_gate` applies the five checks —
 * disabled, duplicate, quiet hours, daily cap, minimum gap — in one place, so a second
 * cron added next month cannot invent its own quieter version of the rules. This file is
 * the typed door to that function plus the two things the database cannot do: build a
 * stable dedup key, and know whether the provider accepted the message.
 *
 * Why a dedup key rather than "did we run recently": Vercel retries a failed invocation.
 * If the send succeeded and the invocation then timed out, the retry is the *same
 * message* and must be a no-op. Time-based checks cannot tell those apart; a hash of the
 * content can.
 */

export type GateResult = {
  /** True only when the caller may send. Every other field explains a refusal. */
  allowed: boolean;
  /** `null` when allowed; otherwise the reason the database gave. */
  reason: string | null;
  /** Plain-language explanation, suitable for a cron log. */
  explanation: string;
};

const REASON_TEXT: Record<string, string> = {
  disabled: "This notification is switched off in the rules.",
  skipped_dedup: "The same message has already been sent. Nothing to do.",
  skipped_quiet: "Quiet hours are in effect; it will wait rather than wake anyone.",
  skipped_day_cap: "The daily limit for this notification has been reached.",
  skipped_rate: "Too soon after the previous message of this kind.",
};

/**
 * A stable key for "this exact message".
 *
 * Built from the kind and the content, so two invocations that produce the same text
 * agree on the key and the second is suppressed. Sorted keys in the payload so a JSON
 * serialisation order cannot change the hash for identical content.
 */
export function buildDedupKey(kind: string, content: string, extra?: Record<string, string | number>): string {
  const payload = extra
    ? Object.keys(extra)
        .sort()
        .map((key) => `${key}=${extra[key]}`)
        .join("&")
    : "";
  return createHash("sha256").update(`${kind}\n${content}\n${payload}`).digest("hex").slice(0, 40);
}

type Logger = { error: (message: string) => void };
const DEFAULT_LOGGER: Logger = { error: (message) => console.error(message) };

/**
 * Asks the database whether this notification may be sent.
 *
 * Fails **closed**: an unreadable gate returns `allowed: false`. A notification that
 * cannot be checked is one that might be a duplicate, might be during quiet hours, and
 * might exceed the day's cap — so the safe answer is not to send it. The alternative
 * (send when unsure) turns every database blip into a duplicate message to the owner.
 */
export async function checkNotificationGate(
  supabase: SupabaseClient,
  options: {
    kind: string;
    dedupKey: string;
    now?: Date;
    logger?: Logger;
    /** When given, a refusal is recorded against this order so its history shows the hold. */
    orderId?: string | null;
  },
): Promise<GateResult> {
  const logger = options.logger ?? DEFAULT_LOGGER;

  const { data, error } = await supabase.rpc("nextvo_notification_gate", {
    p_kind: options.kind,
    p_dedup_key: options.dedupKey,
    p_now: (options.now ?? new Date()).toISOString(),
    p_order_id: options.orderId ?? null,
  });

  if (error) {
    logger.error(`[zenitsu] Notification gate unreadable for ${options.kind}: ${error.message}`);
    return {
      allowed: false,
      reason: "gate_unavailable",
      explanation: "The notification rules could not be read, so nothing was sent.",
    };
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    { allowed?: boolean; reason?: string | null } | null | undefined;

  if (!row) {
    return {
      allowed: false,
      reason: "gate_unavailable",
      explanation: "The notification gate returned no decision, so nothing was sent.",
    };
  }

  const allowed = Boolean(row.allowed);
  const reason = row.reason ?? null;
  return {
    allowed,
    reason,
    explanation: allowed
      ? "Allowed."
      : ((reason ? REASON_TEXT[reason] : undefined) ?? "Suppressed by the notification rules."),
  };
}

/**
 * Records what the provider did.
 *
 * Called only after the gate allowed a send and the attempt was made. `failed` rows do not
 * count toward the daily cap — a provider outage must not silently use up the day's
 * allowance and leave the owner thinking everything is quiet.
 */
export async function recordNotificationOutcome(
  supabase: SupabaseClient,
  options: {
    kind: string;
    dedupKey: string;
    status: "sent" | "failed";
    detail?: string;
    now?: Date;
    logger?: Logger;
    /** Links the outcome to an order so its communication history shows it. */
    orderId?: string | null;
    /** How it was sent; defaults to whatsapp, which is what every caller here uses. */
    channel?: string;
  },
): Promise<boolean> {
  const logger = options.logger ?? DEFAULT_LOGGER;
  const { error } = await supabase.rpc("nextvo_notification_record", {
    p_kind: options.kind,
    p_dedup_key: options.dedupKey,
    p_status: options.status,
    p_detail: options.detail ?? null,
    p_now: (options.now ?? new Date()).toISOString(),
    p_order_id: options.orderId ?? null,
    p_channel: options.channel ?? "whatsapp",
  });
  if (error) {
    logger.error(`[zenitsu] Could not record notification outcome for ${options.kind}: ${error.message}`);
    return false;
  }
  return true;
}

/** Maps a WhatsApp sender's outcome to the log's status vocabulary. */
export function outcomeToStatus(status: string): "sent" | "failed" {
  return status === "sent" ? "sent" : "failed";
}

/**
 * The phrase a briefing should carry when it was held back.
 *
 * A caller that suppressed a message should say so in its response, not return `ok: true`
 * and leave the cron log looking like a delivery. Silence and failure look identical in a
 * log, and the quieter one looks like success.
 */
export function describeSuppression(result: GateResult): string {
  return result.allowed ? "Sent." : `Not sent — ${result.explanation}`;
}
