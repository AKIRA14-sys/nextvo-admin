import { NextResponse, type NextRequest } from "next/server";
import { dispatchPendingEventCalls, recoverStaleWork, sweepMissedCalls } from "@/lib/server/zenitsu/event-calls";
import { pushRingingCalls } from "@/lib/server/mobile/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const noStore = { "Cache-Control": "private, no-store, max-age=0" } as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/**
 * The backstop for event-triggered calls.
 *
 * The owner's own browser drains the queue while the dashboard is open, which is the fast
 * path. This route exists for when it is not open — without it, a product published at
 * midnight would not ring until somebody happened to visit the admin, by which time the
 * event is stale and the call would be suppressed anyway.
 *
 * What this cannot do is ring you. This project is on Vercel's Hobby plan, which allows a
 * cron to run **once per day** and no more often — a five-minutely expression is rejected at
 * deploy time, which is exactly what broke this deploy once. Even on Pro, a
 * browser-based call needs a browser: dispatched while the phone is off, the ring expires
 * unanswered and is recorded as missed.
 *
 * So this is not a delivery path, and it must not be described as one. It is a **reconciler**:
 * it drains the queue (every event older than MAX_EVENT_AGE_MINUTES is marked stale rather
 * than left to rot) and it closes out rings that expired while nobody was watching, so a
 * call cannot stay "ringing" forever in the history. Anything it dispatches is already too
 * old to answer, which is why the outcome is almost always `suppressed`.
 *
 * The real path is the open dashboard, which drains this queue on a short interval and is
 * the only thing that can actually ring you.
 *
 * Same security posture as the briefing route: Vercel sends `Authorization: Bearer
 * $CRON_SECRET`, and an unset secret refuses to run rather than running open.
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return json({ ok: false, error: "CRON_SECRET is not configured; refusing to run unauthenticated." }, 503);
  }
  if (request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return json({ ok: false, error: "Unauthorized." }, 401);
  }

  try {
    // Recovery before dispatch, for the same reason the route does it: a stale claim and a
    // stranded call are both states the queue read cannot see.
    const recovered = await recoverStaleWork();
    const results = await dispatchPendingEventCalls();
    const missed = await sweepMissedCalls();
    // Push any ring that dispatch created (a no-op without FCM configuration or devices).
    const pushed = await pushRingingCalls().catch(() => null);

    return json({
      ok: true,
      considered: results.length,
      ringing: results.filter((result) => result.outcome === "ringing").length,
      deferred: results.filter((result) => result.outcome === "deferred").length,
      suppressed: results.filter((result) => result.outcome === "suppressed").length,
      failed: results.filter((result) => result.outcome === "failed").length,
      missed,
      pushed: pushed?.outcomes.filter((outcome) => outcome.status === "sent").length ?? 0,
      recoveredEvents: recovered.recoveredEvents,
      sweptCalls: recovered.sweptCalls,
    });
  } catch (error) {
    // A queue failure is worth a 500 so Vercel's cron log shows it, not a quiet 200.
    console.error("[cron/event-calls] failed", { message: (error as Error).message });
    return json({ ok: false, error: "Event dispatch failed." }, 500);
  }
}
