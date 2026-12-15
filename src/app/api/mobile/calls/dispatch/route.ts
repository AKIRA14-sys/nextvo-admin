import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { pushRingingCalls } from "@/lib/server/mobile/calls";
import { dispatchPendingEventCalls, recoverStaleWork, sweepMissedCalls } from "@/lib/server/zenitsu/event-calls";

/**
 * POST /api/mobile/calls/dispatch — let the open app ask the server to look at the queue.
 *
 * Exactly the web route's semantics, with bearer auth: the caller cannot name an event, a
 * recipient or a reason — it can only ask the server to drain the event outbox sooner than
 * the daily cron would. Dispatch itself stays a server-only decision (the database dispatch
 * function refuses any connection that is not service-role, and the service client is built
 * only after the bearer token has identified an administrator). Recovery runs first, as on the web.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  try {
    await recoverStaleWork();
    const [dispatched, missed] = await Promise.all([dispatchPendingEventCalls(), sweepMissedCalls()]);
    const pushed = await pushRingingCalls().catch(() => null);
    return json({
      dispatched: dispatched.filter((result) => result.outcome === "ringing").length,
      deferred: dispatched.filter((result) => result.outcome === "deferred").length,
      suppressed: dispatched.filter((result) => result.outcome === "suppressed").length,
      missed,
      pushed: pushed?.outcomes.filter((outcome) => outcome.status === "sent").length ?? 0,
      results: dispatched
        .filter((result) => result.callId !== null)
        .map((result) => ({ callId: result.callId, productName: result.productName })),
    });
  } catch (error) {
    console.error("[mobile/calls/dispatch] failed", { message: (error as Error).message.slice(0, 200) });
    return json({ error: "Event dispatch could not run." }, 500);
  }
}
