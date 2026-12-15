import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { fcmConfigured, sendDataMessage } from "./fcm";

/**
 * Ringing the owner's phone.
 *
 * The database already decides whether a call may exist: the notification gate, the
 * per-owner daily ceiling and the one-ring-at-a-time rule run in SQL, and an incoming
 * session is only created when they allow it. This file does the one thing SQL cannot:
 * deliver a data message to the FCM tokens the authenticated owner registered, so the
 * app can draw the incoming-call screen.
 *
 * Two deliberate properties:
 *
 * 1. **Push is a notification, not the source of truth.** If FCM is unconfigured, the
 *    token is stale, or the network drops, the session row is still `ringing` and the app
 *    finds it by polling `/api/mobile/calls/ring` while it is open. A push failure never
 *    cancels a call and is never reported as a delivered ring.
 * 2. **Every attempt is logged on the call.** `nextvo_call_events` records push_sent,
 *    push_skipped or push_failed with a token-free reason, so "why didn't my phone ring"
 *    has an answer that is a row, not a guess. A ring that was already attempted
 *    (push_sent / push_skipped) is not pushed again on the next dispatcher tick.
 *
 * Tokens are never written to an event, a log line or a response.
 */

export const INCOMING_CALL_PUSH_TYPE = "incoming_call";

/** How many ringing sessions one pass will consider. Bounded so a backlog drains steadily. */
export const PUSH_RING_BATCH = 10;

export type RingPayload = Record<string, string>;

export type RingingSessionRow = {
  id: string;
  admin_id: string;
  ring_reason: string | null;
  opening_message: string | null;
  started_at: string;
  ring_expires_at: string | null;
};

/** The data payload the app reads to draw the incoming-call screen. All values are strings (FCM requirement). */
export function buildRingPayload(session: {
  id: string;
  ring_reason?: string | null;
  opening_message?: string | null;
  started_at?: string | null;
  ring_expires_at?: string | null;
}): RingPayload {
  const reason = (session.ring_reason ?? "").trim() || "Zenitsu is calling.";
  const payload: RingPayload = {
    type: INCOMING_CALL_PUSH_TYPE,
    callId: session.id,
    reason: reason.slice(0, 200),
  };
  if (session.opening_message?.trim()) payload.openingMessage = session.opening_message.trim().slice(0, 400);
  if (session.started_at) payload.startedAt = session.started_at;
  if (session.ring_expires_at) payload.expiresAt = session.ring_expires_at;
  return payload;
}

/** Seconds a ring push stays deliverable: the remaining ring time, clamped to 5..60 seconds. */
export function ringPushTtlSeconds(ringExpiresAt: string | null, nowMs: number = Date.now()): number {
  if (!ringExpiresAt) return 45;
  const remaining = Math.ceil((new Date(ringExpiresAt).getTime() - nowMs) / 1000);
  return Math.min(60, Math.max(5, remaining));
}

export type BriefingRingOutcome = {
  outcome: string;
  adminId: string | null;
  callId: string | null;
  reason: string | null;
};

/**
 * Turns an allowed morning/evening briefing into a ringing call for owners with a device.
 *
 * Called by the briefing cron only after `nextvo_notification_gate` has allowed the send,
 * so the existing once-a-day rule, quiet hours and dedup still decide whether a briefing
 * happens at all. This only chooses the phone as an additional surface for that briefing;
 * it does not create a second schedule. Service-role only, enforced in SQL as well.
 */
export async function dispatchBriefingCall(
  kind: "morning" | "evening",
  message: string,
  reason: string,
  supabase?: SupabaseClient | null,
): Promise<{ configured: boolean; outcomes: BriefingRingOutcome[] }> {
  const client = supabase === undefined ? getSupabaseAdminClient() : supabase;
  if (!client) return { configured: false, outcomes: [] };

  const { data, error } = await client.rpc("nextvo_dispatch_briefing_call", {
    p_kind: kind,
    p_message: message,
    p_reason: reason,
  });
  if (error) {
    // A ring that could not be created must not fail the briefing, which was already
    // written and delivered. It is logged so the omission is visible.
    console.error("[mobile/calls] briefing ring dispatch failed", { message: error.message.slice(0, 200) });
    return { configured: true, outcomes: [] };
  }

  const rows = (Array.isArray(data) ? data : data ? [data] : []) as Array<{
    outcome?: string;
    target_admin?: string | null;
    call_id?: string | null;
    detail?: string | null;
  }>;

  return {
    configured: true,
    outcomes: rows.map((row) => ({
      outcome: String(row.outcome ?? "ignored"),
      adminId: row.target_admin ?? null,
      callId: row.call_id ?? null,
      reason: row.detail ?? null,
    })),
  };
}

export type RingPushOutcome = {
  sessionId: string;
  adminId: string;
  status: "sent" | "skipped" | "failed" | "already_attempted";
  sent: number;
  invalidated: number;
  reason?: string;
};

export type RingPushSummary = {
  configured: boolean;
  considered: number;
  outcomes: RingPushOutcome[];
};

type DeviceRow = { id: string; token: string };

/**
 * Pushes a ring for every ringing call that has not been pushed yet.
 *
 * Uses the service-role client because the cron has no signed-in user, and because
 * deactivating a dead token and writing the event row are server-side maintenance. If no
 * service client is configured, this returns `configured` based on FCM and does nothing:
 * the phone still finds the ring by polling while the app is open.
 */
export async function pushRingingCalls(supabase?: SupabaseClient | null): Promise<RingPushSummary> {
  const client = supabase === undefined ? getSupabaseAdminClient() : supabase;
  const empty: RingPushSummary = { configured: fcmConfigured(), considered: 0, outcomes: [] };
  if (!client) return empty;
  if (!fcmConfigured()) return empty;

  const nowIso = new Date().toISOString();
  const { data: sessions, error } = await client
    .from("nextvo_call_sessions")
    .select("id, admin_id, ring_reason, opening_message, started_at, ring_expires_at")
    .eq("status", "ringing")
    .gt("ring_expires_at", nowIso)
    .order("started_at", { ascending: true })
    .limit(PUSH_RING_BATCH);

  if (error || !sessions || sessions.length === 0) return empty;

  const rows = sessions as RingingSessionRow[];
  const ids = rows.map((row) => row.id);

  const { data: existingEvents } = await client
    .from("nextvo_call_events")
    .select("session_id, event_type")
    .in("session_id", ids)
    .in("event_type", ["push_sent", "push_skipped"]);

  const attempted = new Set(
    ((existingEvents ?? []) as Array<{ session_id: string; event_type: string }>).map((row) => row.session_id),
  );

  const outcomes: RingPushOutcome[] = [];

  for (const session of rows) {
    if (attempted.has(session.id)) {
      outcomes.push({
        sessionId: session.id,
        adminId: session.admin_id,
        status: "already_attempted",
        sent: 0,
        invalidated: 0,
      });
      continue;
    }

    const recordEvent = async (
      eventType: "push_sent" | "push_skipped" | "push_failed",
      detail: Record<string, unknown>,
    ) => {
      await client.from("nextvo_call_events").insert({
        session_id: session.id,
        admin_id: session.admin_id,
        event_type: eventType,
        detail,
      });
    };

    // The owner's "incoming calls" switch is authoritative here too, even though dispatch
    // already checks it: a preference may have been switched off between dispatch and push.
    const { data: prefs } = await client
      .from("nextvo_zenitsu_call_preferences")
      .select("event_calls_enabled")
      .eq("admin_id", session.admin_id)
      .maybeSingle();

    if (prefs && (prefs as { event_calls_enabled?: boolean }).event_calls_enabled === false) {
      await recordEvent("push_skipped", { reason: "disabled" });
      outcomes.push({
        sessionId: session.id,
        adminId: session.admin_id,
        status: "skipped",
        sent: 0,
        invalidated: 0,
        reason: "disabled",
      });
      continue;
    }

    const { data: devices } = await client
      .from("nextvo_push_devices")
      .select("id, token")
      .eq("admin_id", session.admin_id)
      .eq("active", true);

    const deviceRows = (devices ?? []) as DeviceRow[];
    if (deviceRows.length === 0) {
      await recordEvent("push_skipped", { reason: "no_device" });
      outcomes.push({
        sessionId: session.id,
        adminId: session.admin_id,
        status: "skipped",
        sent: 0,
        invalidated: 0,
        reason: "no_device",
      });
      continue;
    }

    const payload = buildRingPayload(session);
    const ttlSeconds = ringPushTtlSeconds(session.ring_expires_at);
    const result = await sendDataMessage(
      deviceRows.map((device) => device.token),
      payload,
      { ttlSeconds },
    );

    if (!result.configured) {
      await recordEvent("push_skipped", { reason: "fcm_not_configured" });
      outcomes.push({
        sessionId: session.id,
        adminId: session.admin_id,
        status: "skipped",
        sent: 0,
        invalidated: 0,
        reason: "fcm_not_configured",
      });
      continue;
    }

    let sent = 0;
    let invalidated = 0;
    let failed = 0;
    let firstFailure: string | undefined;

    for (const item of result.results) {
      const device = deviceRows[item.index];
      if (!device) continue;

      if (item.status === "sent") {
        sent += 1;
      } else if (item.status === "invalid_token") {
        invalidated += 1;
        await client
          .from("nextvo_push_devices")
          .update({
            active: false,
            revoked_at: nowIso,
            last_error: "FCM reports the registration token is no longer valid.",
          })
          .eq("id", device.id);
      } else {
        failed += 1;
        firstFailure = firstFailure ?? item.detail;
        await client
          .from("nextvo_push_devices")
          .update({ last_error: (item.detail ?? "FCM rejected the message.").slice(0, 300) })
          .eq("id", device.id);
      }
    }

    if (sent > 0) {
      await recordEvent("push_sent", { sent, failed, invalidated });
      outcomes.push({ sessionId: session.id, adminId: session.admin_id, status: "sent", sent, invalidated });
    } else {
      const reason = result.message ?? firstFailure ?? "FCM rejected the message.";
      await recordEvent("push_failed", { failed, invalidated, reason: reason.slice(0, 300) });
      outcomes.push({
        sessionId: session.id,
        adminId: session.admin_id,
        status: "failed",
        sent: 0,
        invalidated,
        reason,
      });
    }
  }

  return { configured: true, considered: rows.length, outcomes };
}
