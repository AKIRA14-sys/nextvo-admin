import { NextResponse, type NextRequest } from "next/server";
import { generateBriefing, briefingAsText, isBriefingDue, type BriefingKind } from "@/lib/server/zenitsu/briefing";
import { supabaseSink } from "@/lib/server/ai/usage";
import { readWhatsAppConfig, sendWhatsAppMessage } from "@/lib/server/whatsapp";
import { dispatchBriefingCall, pushRingingCalls } from "@/lib/server/mobile/calls";
import { readFishConfig, speak } from "@/lib/server/voice/fish";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  buildDedupKey,
  checkNotificationGate,
  outcomeToStatus,
  recordNotificationOutcome,
} from "@/lib/server/zenitsu/notifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Morning and evening briefings, triggered by the Vercel crons in vercel.json.
 *
 * One route, two schedules, because the two briefings differ only in which window they
 * report and how they address the owner. Duplicating the route would have meant two
 * places to keep the auth check and the delivery logic correct.
 *
 * Same security posture as the low-stock digest it sits beside:
 *
 * - Vercel signs cron requests with `Authorization: Bearer $CRON_SECRET`. An unset secret
 *   means the route refuses to run, rather than running open. A public endpoint that
 *   spends AI budget and sends WhatsApp messages is an abuse vector.
 * - It uses the service-role client because no admin is signed in at 07:00. That is the
 *   one place in Zenitsu where a session is not available, so it is the one place the
 *   service key appears, and it is never sent anywhere but Supabase.
 *
 * `?kind=morning|evening` selects the briefing. Anything else is refused rather than
 * guessed, so a typo in vercel.json surfaces as a 400 in the cron log instead of
 * silently sending the wrong briefing twice a day.
 *
 * Schedule (G5): the Vercel cron fires once a day at this briefing's fixed time
 * (07:00 / 20:00 Lagos — the Hobby plan rejects any expression that would run more
 * than once per day, which fails the whole deploy). Before anything is generated the
 * route reads the owner's on/off switch from `nextvo_notification_rules` (the same
 * rows the mobile settings screen and the delivery gate use): a disabled briefing
 * returns {skipped: true, reason: "disabled"} without spending anything. The gate's
 * once-per-(kind, Lagos day) rule keeps even a forced re-run from double-sending, and
 * `?force=1` (still behind CRON_SECRET) runs a briefing regardless of the switch.
 */

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

function readKind(request: NextRequest): BriefingKind | null {
  const raw = request.nextUrl.searchParams.get("kind")?.trim().toLowerCase();
  if (raw === "morning" || raw === "evening") return raw;
  return null;
}

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return json({ ok: false, error: "CRON_SECRET is not configured; refusing to run unauthenticated." }, 503);
  }
  if (request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return json({ ok: false, error: "Unauthorized." }, 401);
  }

  const kind = readKind(request);
  if (!kind) {
    return json({ ok: false, error: "Pass ?kind=morning or ?kind=evening." }, 400);
  }

  const anyProvider = ["NVIDIA_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"].some((name) =>
    Boolean(process.env[name]?.trim()),
  );
  if (!anyProvider) {
    return json({ ok: false, kind, error: "No AI provider is configured." }, 503);
  }

  const admin = getSupabaseAdminClient();
  if (!admin) return json({ ok: false, kind, error: "SUPABASE_SERVICE_ROLE_KEY is not configured." }, 503);

  const now = new Date();

  // G5 — the cron runs daily at this briefing's fixed time; the owner's on/off switch
  // (the shared delivery rule, read here so a disabled briefing costs nothing) decides
  // whether this run generates anything. The notification gate's once-per-Lagos-day
  // rule (checked below) is what makes a second run on the same day a no-op, so no
  // schedule — including `?force=1` — can ever double-send.
  const force = request.nextUrl.searchParams.get("force") === "1";
  const kindSlug = kind === "morning" ? "morning_briefing" : "evening_briefing";
  const { data: ruleRow, error: ruleError } = await admin
    .from("nextvo_notification_rules")
    .select("enabled")
    .eq("kind", kindSlug)
    .maybeSingle();
  if (ruleError) {
    // Without the switch we cannot know whether the owner wants this briefing — fail
    // visibly instead of generating something that may be unwanted (and never spend
    // provider credits on a guess).
    return json({ ok: false, kind, failure: "rules_unavailable", error: ruleError.message }, 500);
  }
  const enabled = ((ruleRow as { enabled?: boolean } | null)?.enabled ?? true) === true;
  const timing = isBriefingDue(enabled, now, force);
  if (!timing.due) {
    return json({
      ok: true,
      kind,
      skipped: true,
      reason: "disabled",
      lagosHour: timing.lagosHour,
    });
  }

  const result = await generateBriefing({
    context: { supabase: admin, now: () => now },
    kind,
    now,
    // The service-role client still records usage through the same table, so a briefing
    // counts against the same daily budget as a chat turn.
    sink: supabaseSink(admin as never),
  });

  if (!result.ok) {
    // A failed briefing is not retried here. Retrying inside a cron would multiply the
    // provider calls that just failed; the budget exists to stop exactly that.
    console.warn(`[cron] ${kind} briefing failed: ${result.failure} — ${result.message}`);
    return json(
      { ok: false, kind, failure: result.failure, error: result.message, unavailable: result.unavailable },
      502,
    );
  }

  const storeName = process.env.NEXT_PUBLIC_STORE_NAME || "NEXTVO";
  const message = briefingAsText(result, storeName);

  // Delivered to the operator's own WhatsApp, the same channel the stock digest uses.
  // A briefing with nowhere to go still returns its text, so the cron log carries it.
  const config = readWhatsAppConfig();

  // The rules gate the delivery, not the generation: the briefing was already written and
  // costs nothing more to hold. A Vercel retry produces the same text and therefore the
  // same dedup key, so the second attempt is a no-op instead of a second 07:00 message.
  const dedupKey = buildDedupKey(kindSlug, message);
  const gate = await checkNotificationGate(admin, { kind: kindSlug, dedupKey, now });

  if (!gate.allowed) {
    return json({
      ok: true,
      kind,
      header: result.header,
      text: result.text,
      provider: result.provider,
      model: result.model,
      unavailable: result.unavailable,
      delivery: "suppressed",
      suppressed_because: gate.reason,
      detail: gate.explanation,
      ring: { dispatched: 0, pushed: 0 },
    });
  }

  const outcome = await sendWhatsAppMessage(
    config,
    process.env.BRIEFING_ALERT_PHONE || process.env.LOW_STOCK_ALERT_PHONE,
    message,
  );

  await recordNotificationOutcome(admin, {
    kind: kindSlug,
    dedupKey,
    status: outcomeToStatus(outcome.status),
    detail: outcome.status === "sent" ? result.provider : outcome.reason,
    now,
  });

  // The same briefing, rung on the owner's phone as well as sent to WhatsApp. Only
  // reached when the gate allowed this briefing, so the once-a-day rule, quiet hours and
  // dedup still decide whether a briefing happens at all. A ring is an additional surface
  // for the same output, not a second schedule; if the owner has no registered device or
  // FCM is unconfigured, nothing is created and the response says so.
  const ring = { dispatched: 0, pushed: 0 };
  try {
    const label = `${kind === "morning" ? "Morning" : "Evening"} briefing`;
    const ringResult = await dispatchBriefingCall(kind, `${result.header}. ${result.text}`, label);
    ring.dispatched = ringResult.outcomes.filter((entry) => entry.outcome === "ringing").length;
    if (ring.dispatched > 0) {
      const pushed = await pushRingingCalls();
      ring.pushed = pushed.outcomes.filter((entry) => entry.status === "sent").length;
    }
  } catch (error) {
    // A failed ring must not fail a briefing that was already written and delivered.
    console.warn("[cron/briefing] phone ring skipped", { message: (error as Error).message.slice(0, 200) });
  }

  // Voice is attempted only when a key and a chosen voice are both configured. It is
  // deliberately last and non-fatal: if the text was written, the briefing exists. Audio
  // is a convenience, and a provider outage must not look like a failed briefing.
  const fish = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU");
  let voice: { generated: boolean; detail?: string } = { generated: false, detail: "No voice is configured." };
  if (fish?.referenceId) {
    const spoken = await speak({ text: `${result.header}. ${result.text}`, config: fish });
    voice = spoken.ok ? { generated: true } : { generated: false, detail: spoken.message };
    // Returned as a data URL rather than uploaded: there is no audio bucket, and adding
    // one for a daily clip would be a new storage system for no benefit. The caller can
    // still play it, and the cron log keeps the outcome.
    return json({
      ok: true,
      kind,
      header: result.header,
      text: result.text,
      provider: result.provider,
      model: result.model,
      unavailable: result.unavailable,
      delivery: outcome.status,
      detail: outcome.status === "failed" || outcome.status === "skipped" ? outcome.reason : undefined,
      voice: {
        ...voice,
        model: fish.model,
        audio_base64: spoken.ok ? Buffer.from(spoken.audio).toString("base64") : undefined,
      },
      ring,
    });
  }

  return json({
    ok: true,
    kind,
    header: result.header,
    text: result.text,
    provider: result.provider,
    model: result.model,
    unavailable: result.unavailable,
    delivery: outcome.status,
    detail: outcome.status === "failed" || outcome.status === "skipped" ? outcome.reason : undefined,
    voice,
    ring,
  });
}
