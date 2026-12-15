import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { parseMobileBody } from "@/lib/server/mobile/validation";
import { nextBriefing, type BriefingRule } from "@/lib/server/mobile/schedule";

/**
 * GET/PATCH /api/mobile/settings — the Settings screen's server-side half.
 *
 * The settings screen edits three things that already exist in the database, and nothing
 * new: the per-owner call preferences (`nextvo_zenitsu_call_preferences`), the briefing
 * delivery rules (`nextvo_notification_rules` rows `morning_briefing` / `evening_briefing`)
 * and the `zenitsu` store settings row (voice id and the address used). There is no new
 * settings table and no parallel copy of these values to drift.
 *
 * - "Incoming calls" and "briefings" toggles are real gates read by the server: an
 *   incoming call is suppressed when `event_calls_enabled` is false, and a briefing is
 *   suppressed when its rule row is disabled. The response reads them back after a write
 *   so the app shows what is stored, not what it hoped.
 * - Quiet hours belong to the notification rules and are edited here as hours in Lagos.
 *   The same gate that shields WhatsApp messages and event calls applies them.
 * - The briefing schedule shown on Home is computed from the cron times in
 *   `schedule.ts`, not stored in a second place.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PREFS_COLUMNS = "admin_id, event_calls_enabled, ringtone_enabled, max_calls_per_day, ring_seconds";
const RULE_COLUMNS = "kind, label, enabled, quiet_from_hour, quiet_to_hour";

const patchSchema = z
  .object({
    incomingCallsEnabled: z.boolean().optional(),
    briefingsEnabled: z.boolean().optional(),
    morningEnabled: z.boolean().optional(),
    eveningEnabled: z.boolean().optional(),
    quietFromHour: z.number().int().min(0).max(23).optional(),
    quietToHour: z.number().int().min(0).max(23).optional(),
    ringSeconds: z.number().int().min(15).max(120).optional(),
    addressAs: z.string().trim().min(1).max(40).optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: "Send at least one setting to change.",
  });

type PrefsRow = {
  event_calls_enabled: boolean;
  ringtone_enabled: boolean;
  max_calls_per_day: number;
  ring_seconds: number;
};

type RuleRow = { kind: string; label: string; enabled: boolean; quiet_from_hour: number; quiet_to_hour: number };

async function readSettings(supabase: SupabaseClient, now: Date = new Date()) {
  const [prefsResult, rulesResult] = await Promise.all([
    supabase.from("nextvo_zenitsu_call_preferences").select(PREFS_COLUMNS).maybeSingle(),
    supabase
      .from("nextvo_notification_rules")
      .select(RULE_COLUMNS)
      .in("kind", ["morning_briefing", "evening_briefing"]),
  ]);

  if (prefsResult.error) throw new Error(prefsResult.error.message);
  if (rulesResult.error) throw new Error(rulesResult.error.message);

  const prefs = (prefsResult.data ?? {
    event_calls_enabled: true,
    ringtone_enabled: true,
    max_calls_per_day: 3,
    ring_seconds: 45,
  }) as PrefsRow;

  const rules = (rulesResult.data ?? []) as RuleRow[];
  const briefingsRule = (kind: string) => rules.find((rule) => rule.kind === kind);
  const morning = briefingsRule("morning_briefing");
  const evening = briefingsRule("evening_briefing");
  const briefingRules: BriefingRule[] = [
    { kind: "morning_briefing", enabled: morning?.enabled ?? true },
    { kind: "evening_briefing", enabled: evening?.enabled ?? true },
  ];

  // "Briefings on" means both are on; a single rule left enabled is reported as such
  // rather than flattened into a boolean that hides the difference.
  const briefingsEnabled = briefingRules.every((rule) => rule.enabled);

  return {
    incomingCallsEnabled: prefs.event_calls_enabled,
    briefingsEnabled,
    morningEnabled: morning?.enabled ?? true,
    eveningEnabled: evening?.enabled ?? true,
    quietHours: {
      from: morning?.quiet_from_hour ?? evening?.quiet_from_hour ?? 22,
      to: morning?.quiet_to_hour ?? evening?.quiet_to_hour ?? 7,
    },
    ringSeconds: prefs.ring_seconds,
    schedule: nextBriefing(now, briefingRules),
  };
}

/** GET — current settings, the schedule and what each toggle actually controls. */
export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  try {
    const settings = await readSettings(context.supabase);
    return json({
      settings,
      notes: {
        quietHours:
          "Quiet hours are Lagos time (UTC+1). Zenitsu will not ring or send a briefing inside them; the same rule also governs the existing WhatsApp notifications.",
        briefings:
          "Briefings follow the existing schedule: morning at 07:00 and evening at 20:00 Lagos time. Switching them off silences both the phone ring and the existing delivery.",
      },
    });
  } catch (error) {
    console.error("[mobile/settings] read failed", { message: error instanceof Error ? error.message : "unknown" });
    return json({ error: "Settings could not be loaded." }, 500);
  }
}

/** PATCH — change one or more settings, then read them back. */
export async function PATCH(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const parsed = await parseMobileBody(request, patchSchema);
  if (!parsed.ok) return parsed.response;
  const change = parsed.data;

  try {
    if (change.incomingCallsEnabled !== undefined || change.ringSeconds !== undefined) {
      const update: Record<string, unknown> = { admin_id: context.user.id, updated_at: new Date().toISOString() };
      if (change.incomingCallsEnabled !== undefined) update.event_calls_enabled = change.incomingCallsEnabled;
      if (change.ringSeconds !== undefined) update.ring_seconds = change.ringSeconds;
      // Upsert so a first toggle creates this owner's preferences row with the schema
      // defaults for the columns not named, and later toggles update only what was sent.
      const { error } = await context.supabase
        .from("nextvo_zenitsu_call_preferences")
        .upsert(update, { onConflict: "admin_id" });
      if (error) throw new Error(error.message);
    }

    if (change.morningEnabled !== undefined) {
      const { error } = await context.supabase
        .from("nextvo_notification_rules")
        .update({ enabled: change.morningEnabled, updated_at: new Date().toISOString() })
        .eq("kind", "morning_briefing");
      if (error) throw new Error(error.message);
    }
    if (change.eveningEnabled !== undefined) {
      const { error } = await context.supabase
        .from("nextvo_notification_rules")
        .update({ enabled: change.eveningEnabled, updated_at: new Date().toISOString() })
        .eq("kind", "evening_briefing");
      if (error) throw new Error(error.message);
    }

    if (
      change.briefingsEnabled !== undefined ||
      change.quietFromHour !== undefined ||
      change.quietToHour !== undefined
    ) {
      const update: Record<string, unknown> = {};
      if (change.briefingsEnabled !== undefined) update.enabled = change.briefingsEnabled;
      if (change.quietFromHour !== undefined) update.quiet_from_hour = change.quietFromHour;
      if (change.quietToHour !== undefined) update.quiet_to_hour = change.quietToHour;
      update.updated_at = new Date().toISOString();

      // Quiet hours set for the briefings are applied to both rules and to the event-call
      // rule if present, so one window governs everything that can ring the owner.
      const kinds = ["morning_briefing", "evening_briefing"];
      if (change.quietFromHour !== undefined || change.quietToHour !== undefined) kinds.push("product_published");
      const { error } = await context.supabase.from("nextvo_notification_rules").update(update).in("kind", kinds);
      if (error) throw new Error(error.message);
    }

    if (change.addressAs !== undefined) {
      // Merge into the existing zenitsu settings row rather than overwriting the rest of
      // the owner's configuration (model budget, voice id, instructions).
      const { data: existing, error: readError } = await context.supabase
        .from("nextvo_store_settings")
        .select("key, value")
        .eq("key", "zenitsu")
        .maybeSingle();
      if (readError) throw new Error(readError.message);
      const current =
        existing &&
        typeof (existing as { value?: unknown }).value === "object" &&
        (existing as { value?: unknown }).value
          ? ({ ...((existing as { value: Record<string, unknown> }).value ?? {}) } as Record<string, unknown>)
          : {};
      current.addressAs = change.addressAs;

      // Read-then-write on a single known key, as the web settings page does.
      const { error } = await context.supabase
        .from("nextvo_store_settings")
        .upsert({ key: "zenitsu", value: current }, { onConflict: "key" });
      if (error) throw new Error(error.message);
    }

    const settings = await readSettings(context.supabase);
    return json({ settings });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    console.error("[mobile/settings] write failed", { message });
    const missing = /does not exist|relation/i.test(message);
    return json(
      {
        error: missing
          ? "Settings storage is not set up. Apply the Zenitsu migrations first."
          : "Settings could not be saved.",
      },
      500,
    );
  }
}
