import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { dispatchPendingEventCalls, recoverStaleWork, sweepMissedCalls } from "@/lib/server/zenitsu/event-calls";
import { pushRingingCalls } from "@/lib/server/mobile/calls";

/**
 * Drains the event outbox.
 *
 * Called by the admin's own browser on a timer while the dashboard is open, and by the
 * cron route as a backstop. Both reach the same function, so there is one definition of
 * what "dispatch" means.
 *
 * Why the browser is allowed to trigger it at all: dispatch decides whether to ring based
 * on events that are already committed and a gate that is already authoritative. The
 * caller cannot name an event, cannot choose a recipient and cannot force a ring — it can
 * only ask the server to look at the queue sooner. The database still refuses the call
 * unless the connection is service-role, which this route's client is.
 */

export const dynamic = "force-dynamic";

export async function POST() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  try {
    // Heal first: an event whose dispatcher died is invisible to the queue read below, and
    // a `connecting` session left by a closed tab blocks the one-ring-at-a-time rule.
    // Running recovery before the read is what makes both self-healing rather than manual.
    await recoverStaleWork();

    const [dispatched, missed] = await Promise.all([dispatchPendingEventCalls(), sweepMissedCalls()]);
    // Deliver a data push to the owner's registered phones for any call that is ringing
    // and has not been pushed yet. Optional: with no FCM configuration this is a no-op
    // and the phone still finds the ring by polling while the app is open.
    const pushed = await pushRingingCalls().catch(() => null);
    return json({
      dispatched: dispatched.filter((result) => result.outcome === "ringing").length,
      deferred: dispatched.filter((result) => result.outcome === "deferred").length,
      suppressed: dispatched.filter((result) => result.outcome === "suppressed").length,
      missed,
      pushed: pushed?.outcomes.filter((outcome) => outcome.status === "sent").length ?? 0,
      // Only this admin's own results are returned; the caller is one signed-in owner.
      results: dispatched
        .filter((result) => result.callId !== null)
        .map((result) => ({ callId: result.callId, productName: result.productName })),
    });
  } catch (error) {
    console.error("[zenitsu/call/dispatch] failed", { message: (error as Error).message });
    return json({ error: "Event dispatch could not run." }, 500);
  }
}
