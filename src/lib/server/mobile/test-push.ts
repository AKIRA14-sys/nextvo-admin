import type { SupabaseClient } from "@supabase/supabase-js";
import { readFirebaseConfig, sendDataMessage, type PushOptions } from "@/lib/server/mobile/fcm";

/**
 * The test-notification push: proof that FCM delivery works, and nothing else.
 *
 * The target tokens come from exactly one place — the caller's own active rows in
 * `nextvo_push_devices`, read through the caller's JWT-scoped client, where RLS already
 * enforces `nextvo_is_admin() and admin_id = auth.uid()`. No token is ever read from a
 * request body, so a caller cannot aim a push at another admin's device, and this module
 * never constructs a service-role client.
 *
 * A test push creates no call session, drains no outbox and writes no rows: an invalid
 * token is reported in the response and left for the ring dispatcher to deactivate on the
 * real path (the table has no client write grant), so a stale token can never disable a
 * device that is not the one FCM rejected.
 *
 * Tokens and credentials never appear in a response, a log line or an error: every value
 * returned here is a count, a status word, or one of FCM's token-free messages.
 */

/** Exact strings the Android notification shows (the app defaults to the same). */
export const TEST_PUSH_TITLE = "Zenitsu Connection Test";
export const TEST_PUSH_BODY = "Firebase push notifications are working!";

/** Cap on how many of the caller's devices one test can ring (they normally have one). */
export const TEST_PUSH_DEVICE_LIMIT = 5;

export type TestPushOutcome = {
  status: number;
  body: Record<string, unknown>;
};

type DeviceRow = { id: string; token: string };

type SendFn = typeof sendDataMessage;

/**
 * Sends the test payload to the caller's own active devices and maps the result to an
 * HTTP outcome:
 *   - 503 — FCM has no service-account configuration on the server (checked first, so
 *     "fix the env var" is never masked by "register a device").
 *   - 409 — no active device row exists for this admin; the app must register first.
 *   - 200 — at least one device accepted the message (`invalidTokens`/`failed` report the
 *     rest).
 *   - 502 — FCM rejected everything, with a token-free detail for the screen.
 *   - 500 — the device list itself could not be read.
 *
 * `options` exists for tests: `config: null` simulates missing credentials and `send`
 * replaces the transport without touching the network.
 */
export async function sendTestPushToOwnDevices(
  supabase: SupabaseClient,
  options: PushOptions & { send?: SendFn } = {},
): Promise<TestPushOutcome> {
  const config = options.config === undefined ? readFirebaseConfig() : options.config;
  if (!config) {
    return { status: 503, body: { error: "FCM is not configured on the server." } };
  }

  const { data, error } = await supabase
    .from("nextvo_push_devices")
    .select("id, token")
    .eq("active", true)
    .order("last_seen_at", { ascending: false })
    .limit(TEST_PUSH_DEVICE_LIMIT);

  if (error) {
    console.error("[mobile/devices/test-push] device list failed", { code: error.code });
    return { status: 500, body: { error: "Devices could not be loaded." } };
  }

  const devices = (data ?? []) as DeviceRow[];
  if (devices.length === 0) {
    return {
      status: 409,
      body: {
        error: "No active device is registered. Open the Zenitsu app and sign in to register this device first.",
      },
    };
  }

  const send = options.send ?? sendDataMessage;
  const result = await send(
    devices.map((device) => device.token),
    { type: "test", title: TEST_PUSH_TITLE, message: TEST_PUSH_BODY },
    { ttlSeconds: 120, config, fetchImpl: options.fetchImpl, now: options.now },
  );

  if (!result.configured) {
    // The config existed a moment ago and no longer does; treat it as the same fix.
    return { status: 503, body: { error: "FCM is not configured on the server." } };
  }

  let sent = 0;
  let invalidTokens = 0;
  let failed = 0;
  let firstFailure: string | undefined;
  for (const item of result.results) {
    if (item.status === "sent") {
      sent += 1;
    } else if (item.status === "invalid_token") {
      invalidTokens += 1;
      firstFailure ??= item.detail;
    } else {
      failed += 1;
      firstFailure ??= item.detail;
    }
  }

  if (sent > 0) {
    return {
      status: 200,
      body: { ok: true, sent, devices: devices.length, invalidTokens, failed },
    };
  }

  const detail = (result.message ?? firstFailure ?? "FCM rejected the message.").slice(0, 300);
  return {
    status: 502,
    body: { ok: false, error: "The test notification could not be delivered.", detail, invalidTokens, failed },
  };
}
