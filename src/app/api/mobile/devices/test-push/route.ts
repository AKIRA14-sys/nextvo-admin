import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { sendTestPushToOwnDevices } from "@/lib/server/mobile/test-push";

/**
 * POST /api/mobile/devices/test-push — send a harmless FCM test notification to this
 * admin's own registered devices.
 *
 * The one guard is `requireMobileAdmin`, the same bearer check every mobile route uses:
 * 401 for a missing or rejected token, 403 for a non-administrator. From there the
 * target set is whatever RLS returns for `auth.uid()` — the request body is deliberately
 * never read, so there is no field through which one admin could aim a push at another
 * admin's phone, and no Firebase credential is reachable from this handler.
 *
 * The payload is `{type: "test"}` plus the notification's fixed title and body; the app
 * posts a normal tray notification and never opens the call screen. No call session is
 * created, no dispatcher runs, and the event outbox is untouched.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  // Intentionally ignoring the body: every target token comes from the caller's own
  // active device rows (see test-push.ts). Nothing client-supplied reaches FCM.
  void request;

  const outcome = await sendTestPushToOwnDevices(context.supabase);
  return json(outcome.body, outcome.status);
}
