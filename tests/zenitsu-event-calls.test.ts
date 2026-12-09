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
const squashed = (relative: string) => read(relative).replace(/\s+/g, " ");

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

test("the call screen can adopt an incoming call", () => {
  const page = squashed("src/app/(admin)/zenitsu/call/page.tsx");
  assert.match(page, /acceptIncoming/);
  assert.match(page, /searchParams\.get\("accept"\)/);
  assert.match(page, /nextvo_call_answer|action: "answer"|action: 'answer'|action: "answer"/);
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
