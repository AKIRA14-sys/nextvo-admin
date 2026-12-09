import { NextResponse, type NextRequest } from "next/server";
import { dispatchPendingEventCalls, sweepMissedCalls } from "@/lib/server/zenitsu/event-calls";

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
 * What this cannot do is ring a phone that is switched off. Vercel cron runs every five
 * minutes at best, so this drains the queue late rather than instantly; a call dispatched
 * here may well be recorded as missed because nobody's browser was there to answer it. That
 * is the honest limit of a browser-based call, and it is stated rather than hidden behind a
 * claim that Zenitsu "always reaches you".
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
    const results = await dispatchPendingEventCalls();
    const missed = await sweepMissedCalls();

    return json({
      ok: true,
      considered: results.length,
      ringing: results.filter((result) => result.outcome === "ringing").length,
      deferred: results.filter((result) => result.outcome === "deferred").length,
      suppressed: results.filter((result) => result.outcome === "suppressed").length,
      failed: results.filter((result) => result.outcome === "failed").length,
      missed,
    });
  } catch (error) {
    // A queue failure is worth a 500 so Vercel's cron log shows it, not a quiet 200.
    console.error("[cron/event-calls] failed", { message: (error as Error).message });
    return json({ ok: false, error: "Event dispatch failed." }, 500);
  }
}
