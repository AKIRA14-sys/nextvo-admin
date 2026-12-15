import { availableProviders, checkProviders } from "@/lib/server/ai/gateway";
import { readFishConfig } from "@/lib/server/voice/fish";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { fcmConfigured } from "@/lib/server/mobile/fcm";

/**
 * GET /api/mobile/diagnostics — the Settings screen's "test connection".
 *
 * Reports what is configured on the server without revealing any key, and with `?deep=1`
 * performs one tiny provider call per configured AI provider to prove reachability.
 *
 * The response is deliberately a list of facts, not a single "OK": "the database is
 * reachable but no AI provider key is set" and "everything is configured but FCM is not"
 * are different problems with different fixes. The app prints these as they are.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const deep = new URL(request.url).searchParams.get("deep") === "1";

  // A lightweight read through the caller's own session: proves the token works against
  // PostgREST and that the mobile migration's tables are present for this admin.
  let database: { reachable: boolean; migrationApplied: boolean; detail?: string } = {
    reachable: false,
    migrationApplied: false,
  };
  try {
    const { error } = await context.supabase
      .from("nextvo_push_devices")
      .select("id", { count: "exact", head: true })
      .limit(1);
    if (error) {
      const missing = /does not exist|relation/i.test(error.message);
      database = {
        reachable: true,
        migrationApplied: !missing,
        detail: missing
          ? "Apply supabase/migrations/20261215100000_nextvo_zenitsu_mobile.sql."
          : error.message.slice(0, 200),
      };
    } else {
      database = { reachable: true, migrationApplied: true };
    }
  } catch (error) {
    database = {
      reachable: false,
      migrationApplied: false,
      detail: error instanceof Error ? error.message : "Database could not be reached.",
    };
  }

  const providers = availableProviders();
  let providerChecks: Array<{ provider: string; configured: boolean; reachable: boolean; detail: string }> | undefined;
  if (deep) {
    try {
      const results = await checkProviders();
      providerChecks = results.map((entry) => ({
        provider: entry.provider,
        configured: entry.configured,
        reachable: entry.reachable,
        detail: entry.detail.slice(0, 200),
      }));
    } catch {
      providerChecks = [];
    }
  }

  const fish = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU");

  return json({
    ok: database.reachable && database.migrationApplied && providers.length > 0,
    account: { id: context.user.id, email: context.user.email ?? null },
    database,
    ai: {
      providersConfigured: providers,
      ready: providers.length > 0,
      checks: providerChecks,
    },
    voice: {
      ttsConfigured: Boolean(fish?.referenceId),
      // No key, no id and a key with no id need different fixes; say which it is.
      detail: !fish
        ? "FISH_API_KEY is not set, so replies are text only."
        : !fish.referenceId
          ? "FISH_API_KEY is set but no voice id is configured (FISH_VOICE_ID_ZENITSU or Zenitsu settings)."
          : "Text-to-speech is configured.",
    },
    push: {
      configured: fcmConfigured(),
      detail: fcmConfigured()
        ? "FCM is configured; incoming calls can be pushed to registered devices."
        : "FCM is not configured on the server, so incoming calls are found only while the app is open.",
    },
    serverTime: new Date().toISOString(),
  });
}
