import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  describeRing,
  dispatchPendingEventCalls,
  EVENT_CALL_DISCLOSURES,
  MAX_EVENT_AGE_MINUTES,
  sweepMissedCalls,
} from "../src/lib/server/zenitsu/event-calls";

/**
 * STEP 10 — the server side of event-triggered calls.
 *
 * The SQL suite proves the database behaviour. This covers the parts Postgres cannot see:
 * that the dispatcher records failures instead of throwing, that a stale event is not rung
 * about, and that the ringing screen never promises something the feature cannot do.
 */

const read = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");

/**
 * Source with comments removed, then squashed.
 *
 * Several assertions here are of the form "this string must not appear". A comment that
 * explains *why* the string must not appear would otherwise trip its own test — which
 * happened twice in this repo, once on `getUserMedia` and once on `action: "answer"`.
 * The test should measure code, not prose.
 */
const code = (relative: string) =>
  read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/\s+/g, " ");

/** A minimal stand-in for the Supabase client, recording what was asked of it. */
function fakeClient(options: {
  events?: { id: string; product_name: string | null; admin_id: string | null; created_at: string }[];
  rpcResult?: { data?: unknown; error?: { message: string } | null };
  sessions?: { id: string }[];
}) {
  const calls: { table?: string; rpc?: string; update?: Record<string, unknown> }[] = [];

  const builder = (table: string) => {
    const state: { update?: Record<string, unknown> } = {};
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      limit: () =>
        Promise.resolve({
          data: table === "nextvo_zenitsu_events" ? (options.events ?? []) : (options.sessions ?? []),
          error: null,
        }),
      lt: () => Promise.resolve({ data: options.sessions ?? [], error: null }),
      update: (values: Record<string, unknown>) => {
        state.update = values;
        calls.push({ table, update: values });
        return {
          eq: () => ({
            eq: () => Promise.resolve({ data: null, error: null }),
          }),
        };
      },
    };
    return chain;
  };

  return {
    calls,
    from: (table: string) => builder(table),
    rpc: (name: string) => {
      calls.push({ rpc: name });
      return Promise.resolve(
        options.rpcResult ?? { data: [{ outcome: "ringing", call_id: "call-1", reason: null }], error: null },
      );
    },
  };
}

// -------------------------------------------------------------------------------------
// Dispatch
// -------------------------------------------------------------------------------------

test("a pending event becomes a ringing call", async () => {
  const client = fakeClient({
    events: [{ id: "evt-1", product_name: "Blender", admin_id: "admin-1", created_at: new Date().toISOString() }],
    rpcResult: { data: [{ outcome: "ringing", call_id: "call-1", reason: null }], error: null },
  });

  const results = await dispatchPendingEventCalls(client as never);
  assert.equal(results.length, 1);
  assert.equal(results[0].outcome, "ringing");
  assert.equal(results[0].callId, "call-1");
  assert.ok(client.calls.some((call) => call.rpc === "nextvo_dispatch_event_call"));
});

test("an empty queue does nothing and does not error", async () => {
  const client = fakeClient({ events: [] });
  const results = await dispatchPendingEventCalls(client as never);
  assert.deepEqual(results, []);
});

test("a stale event is suppressed rather than ringing late", async () => {
  // Ringing someone to tell them about something that happened an hour ago is worse than
  // not ringing: it interrupts them for news they already have.
  const old = new Date(Date.now() - (MAX_EVENT_AGE_MINUTES + 15) * 60_000).toISOString();
  const client = fakeClient({
    events: [{ id: "evt-old", product_name: "Old Product", admin_id: "admin-1", created_at: old }],
  });

  const results = await dispatchPendingEventCalls(client as never);
  assert.equal(results[0].outcome, "suppressed");
  assert.equal(results[0].reason, "stale");
  // And it is marked, not left pending to be reconsidered forever.
  const update = client.calls.find((call) => call.update?.suppressed_reason === "stale");
  assert.ok(update, "a stale event must be closed, or the queue never drains");
});

test("one failing event does not stop the ones behind it", async () => {
  // A queue that stops on the first error is a queue that silently backs up.
  const now = new Date().toISOString();
  let dispatched = 0;
  const client = {
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        limit: () =>
          Promise.resolve({
            data: [
              { id: "evt-bad", product_name: "Bad", admin_id: "admin-1", created_at: now },
              { id: "evt-good", product_name: "Good", admin_id: "admin-1", created_at: now },
            ],
            error: null,
          }),
        update: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) }),
        lt: () => Promise.resolve({ data: [], error: null }),
      };
      return chain;
    },
    rpc: () => {
      dispatched += 1;
      if (dispatched === 1) return Promise.resolve({ data: null, error: { message: "boom" } });
      return Promise.resolve({ data: [{ outcome: "ringing", call_id: "call-2", reason: null }], error: null });
    },
  };

  const results = await dispatchPendingEventCalls(client as never);
  assert.equal(results.length, 2);
  assert.equal(results[0].outcome, "failed");
  assert.equal(results[0].reason, "boom");
  assert.equal(results[1].outcome, "ringing", "the second event was still processed");
});

test("a dispatch failure is recorded with its reason", async () => {
  const client = fakeClient({
    events: [{ id: "evt-1", product_name: "P", admin_id: "admin-1", created_at: new Date().toISOString() }],
    rpcResult: { data: null, error: { message: "the database said no" } },
  });

  await dispatchPendingEventCalls(client as never);
  const failure = client.calls.find((call) => call.update?.status === "failed");
  assert.ok(failure, "the failure must be visible on the event");
  assert.match(String(failure.update?.last_error), /database said no/);
});

test("an unconfigured deployment says so instead of looking like an empty queue", async () => {
  // Returning [] here would look identical to "nothing to do", which hides a real fault.
  await assert.rejects(() => dispatchPendingEventCalls(undefined as never), /not configured|not configured/i);
});

// -------------------------------------------------------------------------------------
// Missed calls
// -------------------------------------------------------------------------------------

test("expired rings are marked missed", async () => {
  const client = fakeClient({ sessions: [{ id: "call-1" }, { id: "call-2" }] });
  const count = await sweepMissedCalls(client as never);
  assert.equal(count, 2);
});

test("an unconfigured deployment reports zero missed rather than throwing", async () => {
  // The sweep runs on a timer; a throw there would be noise, not information.
  assert.equal(await sweepMissedCalls(undefined as never), 0);
});

// -------------------------------------------------------------------------------------
// What the owner is told
// -------------------------------------------------------------------------------------

test("the ring description names the product", () => {
  assert.match(describeRing(null, "Blender"), /Blender/);
  assert.match(describeRing("fallback reason", "Blender"), /Blender/, "the product wins over the generic reason");
});

test("a call with no product still says something useful", () => {
  assert.match(describeRing("Something happened", null), /Something happened/);
  assert.match(describeRing(null, null), /business event/, "never an empty ring screen");
});

test("the disclosures do not overpromise", () => {
  const text = EVENT_CALL_DISCLOSURES.join(" ");
  assert.match(text, /cannot hear you until you answer/i, "listening must not be implied before answering");
  assert.match(text, /No microphone is requested/i);
  assert.match(text, /recorded as missed/, "and the closed-browser case is admitted");
  assert.match(text, /no new permission/i);
});

// -------------------------------------------------------------------------------------
// The seams
// -------------------------------------------------------------------------------------

test("the overlay never requests the microphone before Answer", () => {
  // The single most important promise of this feature: a dashboard that grabs the
  // microphone on load, for a call that may never come, is one people stop trusting.
  // Strip comments first: the file's own documentation mentions getUserMedia to explain why
  // it is not here, and a check that cannot tell code from prose would fail on the comment
  // that documents the promise.
  const code = read("src/components/IncomingCallHost.tsx")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*\*.*$/gm, "");
  assert.ok(!/getUserMedia/.test(code), "the overlay must not touch the microphone; that belongs to the call screen");
  assert.ok(!/requestMicrophone/.test(code), "nor call the permission helper");
});

test("the overlay is mounted in the authenticated layout, not one page", () => {
  // A call that only reaches the owner on one screen is not an incoming call.
  const layout = read("src/app/(admin)/layout.tsx");
  assert.match(layout, /IncomingCallHost/);
  assert.match(layout, /<IncomingCallHost \/>/);
});

test("answering navigates to the existing call screen rather than a second implementation", () => {
  const source = read("src/components/IncomingCallHost.tsx");
  assert.match(source, /\/zenitsu\/call\?accept=/);
  // The transcript, the cap and the turn engine live there; duplicating them here would
  // be the second engine this task explicitly forbids.
  assert.ok(!/\/api\/zenitsu\/call\/turn/.test(source), "the overlay must not run its own turn loop");
});

test("the call screen adopts an incoming call instead of answering it again", () => {
  // This test used to assert the opposite: that the page contains `action: "answer"`.
  // That assertion described the double-answer bug as though it were the design. The
  // overlay answered, the page answered again, the database correctly refused the second
  // request, and the owner's call broke. An assertion can encode a bug.
  const page = code("src/app/(admin)/zenitsu/call/page.tsx");
  assert.match(page, /adoptIncoming/);
  assert.match(page, /searchParams\.get\("accept"\)/);

  // The page must not POST an answer for an incoming call. One Answer action, one
  // transition — the page is the sole writer, and the incoming path only reads.
  const adoptBody = page.slice(page.indexOf("adoptIncoming"), page.indexOf("startCall"));
  assert.ok(
    !/action: "answer"/.test(adoptBody),
    "adopting must not answer: the overlay already did, and answering twice is the bug",
  );
  assert.match(adoptBody, /\/api\/zenitsu\/call\/ring\?adopt=/, "it reads the session it was handed");
});

test("no component other than the call screen answers a call", () => {
  // The regression guard for the double-answer bug. The overlay used to POST
  // action:"answer" and then navigate, so two writers existed and the second always lost.
  const overlay = code("src/components/IncomingCallHost.tsx");
  const actBody = overlay.slice(overlay.indexOf("async function act("), overlay.indexOf("if (!call) return null"));

  // The structural property, which no string match on `action` can express.
  //
  // `act` has exactly one fetch, and it comes *after* the answer branch has already
  // returned. So the request can only ever be reached by decline. That is the fix stated
  // as control flow rather than as the absence of a substring.
  const answerAt = actBody.indexOf('if (action === "answer")');
  const fetchAt = actBody.indexOf("fetch(");
  assert.ok(answerAt > 0 && fetchAt > answerAt, "the answer branch precedes the only request");

  const branch = actBody.slice(answerAt, fetchAt);
  assert.match(branch, /return;/, "the answer branch returns before any request is built");
  assert.match(branch, /location\.assign/, "and all it does is hand off to the call screen");

  assert.match(actBody, /location\.assign\(`\/zenitsu\/call\?accept=/, "it hands off instead");
  // Decline is the overlay's own, because no page is reached: the request above is
  // reachable only on that path, which the control-flow check established.

  // A rapid double tap must not produce two transitions. State is async; the guard is a ref.
  assert.match(overlay, /busyRef\.current/, "the tap guard is synchronous, not just the disabled attribute");
});

test("declining is a real recorded state, not a dismissed dialog", () => {
  const source = read("src/components/IncomingCallHost.tsx");
  // The action travels as a parameter, so the assertion is on the call sites and the
  // request body rather than on a literal string next to it.
  assert.match(source, /act\("decline"\)/, "a red button that only hides the card would be a lie");
  assert.match(source, /act\("answer"\)/);
  assert.match(source, /JSON\.stringify\(\{ callId: call\.id, action \}\)/, "the action reaches the server");
  assert.match(source, /action: "missed"/, "an expired ring is recorded, not forgotten");
});

test("the ringing tone failure is silent and does not block the call", () => {
  const source = read("src/components/IncomingCallHost.tsx");
  // Autoplay policies will block this on many machines; the visual ring must carry on.
  assert.match(source, /Autoplay policy|catch/);
});

test("dispatch is gated by an admin session and never trusts the browser with the decision", () => {
  const route = read("src/app/api/zenitsu/call/dispatch/route.ts");
  assert.match(route, /requireAdmin\(\)/);
  // The caller cannot name an event or a recipient: it can only ask the server to look.
  assert.ok(!/body\.|request\.json/.test(route), "the dispatch route takes no input from the caller");
});

test("the ring route scopes reads through the owner-filtered view", () => {
  const route = read("src/app/api/zenitsu/call/ring/route.ts");
  assert.match(route, /nextvo_incoming_calls/, "the view is what the client reads");
  assert.match(route, /requireAdmin\(\)/);
});

test("the cron backstop fails closed without its secret", () => {
  const route = read("src/app/api/cron/event-calls/route.ts");
  assert.match(route, /CRON_SECRET/);
  assert.match(route, /503/);
  assert.match(route, /401/);
});

test("the cron backstop is scheduled", () => {
  const config = JSON.parse(read("vercel.json")) as { crons: { path: string }[] };
  assert.ok(
    config.crons.some((cron) => cron.path === "/api/cron/event-calls"),
    "an unscheduled backstop is not a backstop",
  );
});

test("no event-triggered call can be created by a browser", () => {
  // The database enforces service-role for dispatch; this checks no route quietly gives a
  // browser that capability.
  const route = read("src/app/api/zenitsu/call/dispatch/route.ts");
  assert.ok(
    !/nextvo_dispatch_event_call/.test(route),
    "dispatch goes through the library, which uses the service client",
  );
});

test("an incoming ring uses Realtime, with polling as the floor", () => {
  // The ring must not wait on one mechanism. Realtime makes it appear promptly; the poll
  // is what keeps it working when the socket is blocked, which happens behind corporate
  // proxies and in some mobile browsers.
  const source = code("src/components/IncomingCallHost.tsx");
  assert.match(source, /channel\("zenitsu-incoming-ring"\)/, "a named channel, so it can be removed");
  assert.match(source, /postgres_changes/, "it subscribes to row changes, not to a poll of its own");
  assert.match(source, /nextvo_call_sessions/, "and to the table that actually rings");
  assert.match(source, /setInterval\(\(\) => void check\(\), POLL_MS\)/, "the poll still exists");
  assert.match(source, /removeChannel/, "and the channel is removed on unmount, not merely unsubscribed");
});

test("the subscription is guarded, so an unconfigured project still gets the poll", () => {
  const source = code("src/components/IncomingCallHost.tsx");
  assert.match(source, /if \(SUPABASE_CONFIGURED\)/, "no attempt without configuration");
  // A throw here would take the whole overlay down with it.
  assert.match(source, /try \{[\s\S]*?channel\("zenitsu-incoming-ring"\)/, "wrapped, because a socket can throw");
});

test("dispatch heals stale claims and stranded calls before reading the queue", () => {
  // Both are states the queue read cannot see: an event stuck in `dispatching` is not
  // pending, and a call stuck in `connecting` is not ringing. Recovery has to run first.
  const route = code("src/app/api/zenitsu/call/dispatch/route.ts");
  const recoveryAt = route.indexOf("recoverStaleWork()");
  const readAt = route.indexOf("dispatchPendingEventCalls()");
  assert.ok(recoveryAt > 0, "the route calls recovery");
  assert.ok(recoveryAt < readAt, "and it does so before dispatching");

  const lib = code("src/lib/server/zenitsu/event-calls.ts");
  assert.match(lib, /nextvo_recover_stale_dispatches/);
  assert.match(lib, /nextvo_sweep_abandoned_calls/);
});

test("the cron reconciler heals too, and reports what it healed", () => {
  const route = code("src/app/api/cron/event-calls/route.ts");
  assert.match(route, /recoverStaleWork\(\)/);
  assert.match(route, /recoveredEvents/);
  assert.match(route, /sweptCalls/);
  // Still fails closed without a secret: recovery is service-role and must not be open.
  assert.match(route, /CRON_SECRET is not configured/);
});

test("adopting a call reports which terminal state it is in, not one generic error", () => {
  // The old code turned every failure into "that call is no longer ringing", which is the
  // same message for an expired call, a declined one and one answered in another tab.
  const page = code("src/app/(admin)/zenitsu/call/page.tsx");
  for (const state of ["declined", "missed", "failed", "ended"]) {
    assert.match(page, new RegExp(`${state}:`), `the page names the ${state} state`);
  }
  assert.match(page, /no longer available/, "and has a fallback for a state it does not know");
});

test("a denied microphone does not leave the call stuck in starting", () => {
  const page = code("src/app/(admin)/zenitsu/call/page.tsx");
  const adoptBody = page.slice(page.indexOf("adoptIncoming"), page.indexOf("startCall"));
  // The session is adopted before the microphone is requested, so a refusal leaves a live
  // call that can still be ended — rather than one that never left `starting`.
  const sessionAt = adoptBody.indexOf('setState("live")');
  const micAt = adoptBody.indexOf("ensureMicrophone()");
  assert.ok(sessionAt > 0 && micAt > 0, "both steps exist");
  assert.ok(sessionAt < micAt, "the call goes live before the microphone is requested");
  assert.match(adoptBody, /if \(!mic\)[\s\S]{0,120}setState\("live"\)/, "a refusal keeps the call live");
});

test("a rapid double tap cannot produce two answers", () => {
  const source = code("src/components/IncomingCallHost.tsx");
  // State is asynchronous: two taps in one frame both read the same `busy`. Only a ref is
  // synchronous enough to stop the second.
  assert.match(source, /busyRef\.current = true/, "the guard is set synchronously");
  assert.match(source, /if \(busyRef\.current\) return/, "and checked before anything else");
});
