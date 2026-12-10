import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";

/**
 * Event-triggered calls: the server side of "a product was published, so Zenitsu rings".
 *
 * The database already did the hard part. A trigger on `products` writes the event in the
 * same transaction as the publication, so a publish that rolls back leaves nothing behind
 * and every publication path is covered without any of them knowing this exists. What is
 * left is to look at the pending events and turn them into ringing calls.
 *
 * Two shapes this deliberately takes:
 *
 * 1. **A poller, not a webhook.** Supabase's database webhooks would need a public endpoint
 *    and a shared secret, and would fire outside the transaction — reintroducing exactly
 *    the inconsistency the outbox exists to prevent. A poll over an indexed partial index
 *    of `status = 'pending'` is cheap, and it is the same design that survives the server
 *    being down: the events are still there when it comes back.
 *
 * 2. **Failures are recorded, not thrown.** One malformed event must not block the queue
 *    behind it, and an operator has to be able to see what happened. Every path writes an
 *    outcome, including "nobody to call".
 */

/** How many events one poll will consider. Bounded so a backlog drains steadily. */
export const DISPATCH_BATCH = 10;

export type EventOutcome = "ringing" | "suppressed" | "deferred" | "ignored" | "no_recipient" | "failed";

export type DispatchResult = {
  eventId: string;
  productName: string;
  outcome: EventOutcome;
  callId: string | null;
  reason: string | null;
};

type PendingEvent = {
  id: string;
  product_name: string | null;
  admin_id: string | null;
  created_at: string;
};

/**
 * An event older than this is not worth ringing about.
 *
 * Calling someone to tell them about something that happened yesterday is worse than not
 * calling: it interrupts them for news they already have. The window is generous enough to
 * survive a short outage and short enough to stay relevant.
 */
export const MAX_EVENT_AGE_MINUTES = 30;

/**
 * Turns pending events into ringing calls.
 *
 * The service-role client is used because dispatch is a server-only decision: a browser
 * must never be able to make Zenitsu ring an administrator. The database enforces that
 * too — `nextvo_dispatch_event_call` raises unless `auth.role()` is `service_role` — so
 * this is defence in depth rather than the only guard.
 */
/**
 * Heals events whose dispatcher died mid-claim, and calls left open by a dead browser.
 *
 * Both are recovery rather than delivery, and both are idempotent, so running them on
 * every poll is safe and cheaper than reasoning about when to run them.
 *
 * Why this has to exist at all: a plpgsql EXCEPTION block runs inside the aborted
 * transaction, so it can re-raise but cannot leave a write behind. When a dispatch fails,
 * the claim rolls back with it — and when the failure is a compile error, the handler
 * cannot run at all. Either way the row's fate has to be decided by a *separate*
 * statement, which is this one.
 *
 * Returns counts so a caller can tell "nothing to do" from "the database is unreachable".
 */
export async function recoverStaleWork(supabase?: SupabaseClient): Promise<{
  recoveredEvents: number;
  sweptCalls: number;
}> {
  const client = supabase ?? getSupabaseAdminClient();
  if (!client) return { recoveredEvents: 0, sweptCalls: 0 };

  // Both are service-role only by grant, which is why this uses the admin client. A
  // failure is reported as zero rather than thrown: a recovery pass must never be the
  // reason a dispatch call fails.
  const [recovered, swept] = await Promise.all([
    client.rpc("nextvo_recover_stale_dispatches", { p_grace_minutes: 10 }),
    client.rpc("nextvo_sweep_abandoned_calls", { p_grace_minutes: 20 }),
  ]);

  return {
    recoveredEvents: recovered.error ? 0 : Number(recovered.data ?? 0),
    sweptCalls: swept.error ? 0 : Number(swept.data ?? 0),
  };
}

export async function dispatchPendingEventCalls(supabase?: SupabaseClient): Promise<DispatchResult[]> {
  // No client means no Supabase configuration, which is a deployment fault rather than an
  // empty queue. Saying so is better than returning [] and looking successful.
  const client = supabase ?? getSupabaseAdminClient();
  if (!client) throw new Error("Supabase is not configured, so events cannot be dispatched.");

  const { data: events, error } = await client
    .from("nextvo_zenitsu_events")
    .select("id, product_name, admin_id, created_at")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(DISPATCH_BATCH);

  if (error) {
    // A read failure is the caller's to report; there is nothing to record per-event.
    throw new Error(`Pending events could not be read: ${error.message}`);
  }
  if (!events || events.length === 0) return [];

  const results: DispatchResult[] = [];

  for (const event of events as PendingEvent[]) {
    const ageMinutes = (Date.now() - new Date(event.created_at).getTime()) / 60_000;

    if (ageMinutes > MAX_EVENT_AGE_MINUTES) {
      // Marked suppressed rather than left pending, or every poll would reconsider it
      // forever and the queue would never drain.
      await client
        .from("nextvo_zenitsu_events")
        .update({
          status: "suppressed",
          suppressed_reason: "stale",
          processed_at: new Date().toISOString(),
        })
        .eq("id", event.id)
        .eq("status", "pending");

      results.push({
        eventId: event.id,
        productName: event.product_name ?? "",
        outcome: "suppressed",
        callId: null,
        reason: "stale",
      });
      continue;
    }

    const { data, error: dispatchError } = await client.rpc("nextvo_dispatch_event_call", {
      p_event_id: event.id,
    });

    if (dispatchError) {
      // One bad event must not stop the queue. Record it and move on, so the reason is
      // visible rather than inferred from an event that never leaves 'pending'.
      await client
        .from("nextvo_zenitsu_events")
        .update({
          status: "failed",
          last_error: dispatchError.message.slice(0, 500),
          processed_at: new Date().toISOString(),
        })
        .eq("id", event.id)
        .eq("status", "pending");

      results.push({
        eventId: event.id,
        productName: event.product_name ?? "",
        outcome: "failed",
        callId: null,
        reason: dispatchError.message.slice(0, 200),
      });
      continue;
    }

    const row = (Array.isArray(data) ? data[0] : data) as {
      outcome?: string;
      call_id?: string | null;
      reason?: string | null;
    } | null;

    results.push({
      eventId: event.id,
      productName: event.product_name ?? "",
      outcome: (row?.outcome ?? "ignored") as EventOutcome,
      callId: row?.call_id ?? null,
      reason: row?.reason ?? null,
    });
  }

  return results;
}

/**
 * Marks expired rings as missed.
 *
 * A ringing call that nobody answers has to stop ringing even if the owner's browser is
 * closed — that is what makes "missed" a fact rather than a guess. The browser also calls
 * the same RPC when it notices its own ring expired, and the function tolerates the race:
 * whichever arrives second finds nothing to update and is silent about it.
 */
export async function sweepMissedCalls(supabase?: SupabaseClient): Promise<number> {
  const client = supabase ?? getSupabaseAdminClient();
  if (!client) return 0;

  const { data, error } = await client
    .from("nextvo_call_sessions")
    .select("id")
    .eq("status", "ringing")
    .lt("ring_expires_at", new Date().toISOString());

  if (error || !data) return 0;

  let missed = 0;
  for (const row of data as { id: string }[]) {
    const { error: markError } = await client.rpc("nextvo_call_mark_missed", { p_call_id: row.id });
    if (!markError) missed += 1;
  }
  return missed;
}

/**
 * What the owner should be able to say about this feature.
 *
 * Kept next to the code that implements it, because a promise written in a document drifts
 * away from the behaviour it describes.
 */
export const EVENT_CALL_DISCLOSURES = [
  "Zenitsu can ring you here. It cannot hear you until you answer.",
  "No microphone is requested when the dashboard loads, or while a call is ringing.",
  "If this page is closed, the call is recorded as missed and the event stays in your history.",
  "These calls are informational. Answering one grants no new permission.",
] as const;

/** The sentence the ringing screen shows, derived from the event rather than the call. */
export function describeRing(reason: string | null, productName: string | null): string {
  if (productName) return `New product published: ${productName}`;
  const trimmed = (reason ?? "").trim();
  return trimmed || "Zenitsu is calling about a business event.";
}
