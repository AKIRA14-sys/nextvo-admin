import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildDedupKey,
  checkNotificationGate,
  describeSuppression,
  outcomeToStatus,
  recordNotificationOutcome,
} from "../src/lib/server/zenitsu/notifications";

/**
 * STEP 4 — notification rules, from the caller's side.
 *
 * The SQL tests prove the gate's five refusals against a real database. These prove the
 * layer above it: that a caller cannot send by accident, that a retried invocation is
 * recognised as the same message, and that an unreadable gate holds the message rather
 * than sending it.
 */

const silent = { error: () => {} };

/**
 * A Supabase-shaped stub. TEST FIXTURE — it exists so the gate wrapper's branching can be
 * exercised without a network and is never reachable from production code.
 */
function stub(options: { data?: unknown; error?: { message: string } | null }) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    client: {
      rpc: (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return Promise.resolve({ data: options.data ?? null, error: options.error ?? null });
      },
    },
  };
}

// -------------------------------------------------------------------------------------
// The dedup key: the property that makes a retry harmless
// -------------------------------------------------------------------------------------

test("the same content produces the same key, every time", () => {
  const a = buildDedupKey("morning_briefing", "Revenue was ₦120,000 yesterday.");
  const b = buildDedupKey("morning_briefing", "Revenue was ₦120,000 yesterday.");
  assert.equal(a, b, "two runs of the same digest must agree or dedup cannot work");
});

test("different content produces a different key", () => {
  const a = buildDedupKey("morning_briefing", "Revenue was ₦120,000 yesterday.");
  const b = buildDedupKey("morning_briefing", "Revenue was ₦121,000 yesterday.");
  assert.notEqual(a, b);
});

test("the same text under a different kind is not a duplicate", () => {
  const a = buildDedupKey("morning_briefing", "Nothing to report.");
  const b = buildDedupKey("evening_briefing", "Nothing to report.");
  assert.notEqual(a, b, "a morning and an evening briefing must both be sendable");
});

test("metadata order does not change the key", () => {
  const a = buildDedupKey("low_stock_digest", "3 items low", { threshold: 5, count: 3 });
  const b = buildDedupKey("low_stock_digest", "3 items low", { count: 3, threshold: 5 });
  assert.equal(a, b, "object key order must not create a false difference");
});

test("the key is bounded and stable across processes", () => {
  const key = buildDedupKey("low_stock_digest", "x".repeat(5000));
  assert.ok(key.length <= 40, "a bounded key keeps the index small");
  assert.match(key, /^[0-9a-f]+$/, "hex, so it is safe in a query parameter");
});

// -------------------------------------------------------------------------------------
// The gate: fail closed
// -------------------------------------------------------------------------------------

test("an allowed decision passes through", async () => {
  const { client } = stub({ data: [{ allowed: true, reason: null }] });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await checkNotificationGate(client as any, {
    kind: "morning_briefing",
    dedupKey: "k",
    logger: silent,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, null);
});

test("a suppressed decision carries a reason a human can read", async () => {
  const { client } = stub({ data: [{ allowed: false, reason: "skipped_quiet" }] });
  const result = await checkNotificationGate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "morning_briefing", dedupKey: "k", logger: silent },
  );
  assert.equal(result.allowed, false);
  assert.match(result.explanation, /Quiet hours/);
});

test("an unreadable gate refuses rather than sending", async () => {
  // This is the important one. If the rules cannot be read, sending is a guess — and the
  // failure mode of a wrong guess is a duplicate WhatsApp at 02:00.
  const { client } = stub({ error: { message: "connection reset" } });
  const result = await checkNotificationGate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "morning_briefing", dedupKey: "k", logger: silent },
  );
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "gate_unavailable");
});

test("an empty gate response refuses too", async () => {
  const { client } = stub({ data: [] });
  const result = await checkNotificationGate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "morning_briefing", dedupKey: "k", logger: silent },
  );
  assert.equal(result.allowed, false, "no decision is not permission");
});

test("a truthy non-boolean allowed value is normalised", async () => {
  const { client } = stub({ data: [{ allowed: "true", reason: null }] });
  const result = await checkNotificationGate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "morning_briefing", dedupKey: "k", logger: silent },
  );
  assert.equal(result.allowed, true);
});

test("the gate is asked with the kind, the key and the moment", async () => {
  const at = new Date("2026-12-05T07:00:00Z");
  const { client, calls } = stub({ data: [{ allowed: true }] });
  await checkNotificationGate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "evening_briefing", dedupKey: "abc", now: at, logger: silent },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "nextvo_notification_gate");
  assert.equal(calls[0].args.p_kind, "evening_briefing");
  assert.equal(calls[0].args.p_dedup_key, "abc");
  assert.equal(calls[0].args.p_now, at.toISOString(), "the moment must be explicit so quiet hours are testable");
});

// -------------------------------------------------------------------------------------
// Recording what happened
// -------------------------------------------------------------------------------------

test("a sent message is recorded as sent", async () => {
  const { client, calls } = stub({ data: 1 });
  const ok = await recordNotificationOutcome(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "low_stock_digest", dedupKey: "k", status: "sent", detail: "count=3", logger: silent },
  );
  assert.equal(ok, true);
  assert.equal(calls[0].args.p_status, "sent");
});

test("a provider failure is recorded as failed, not as silence", async () => {
  // The distinction matters because the daily cap counts only 'sent': a provider outage
  // must not quietly consume the day's allowance.
  assert.equal(outcomeToStatus("sent"), "sent");
  assert.equal(outcomeToStatus("failed"), "failed");
  assert.equal(outcomeToStatus("skipped"), "failed", "a skip for a missing key is not a delivery");

  const { client } = stub({ data: 1 });
  const ok = await recordNotificationOutcome(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "low_stock_digest", dedupKey: "k", status: "failed", detail: "no phone", logger: silent },
  );
  assert.equal(ok, true);
});

test("a recording failure is reported rather than swallowed", async () => {
  const { client } = stub({ error: { message: "denied" } });
  const ok = await recordNotificationOutcome(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client as any,
    { kind: "low_stock_digest", dedupKey: "k", status: "sent", logger: silent },
  );
  assert.equal(ok, false, "the caller must know the record did not land");
});

// -------------------------------------------------------------------------------------
// Wording
// -------------------------------------------------------------------------------------

test("a suppression is described as not sent, never as success", () => {
  const text = describeSuppression({
    allowed: false,
    reason: "skipped_quiet",
    explanation: "Quiet hours are in effect; it will wait rather than wake anyone.",
  });
  assert.match(text, /^Not sent/);
  assert.match(text, /Quiet hours/);
});

// -------------------------------------------------------------------------------------
// The crons actually consult the gate
// -------------------------------------------------------------------------------------

test("both scheduled senders check the rules before sending", () => {
  // A gate nobody calls is just a table. These are the two paths that can wake the owner.
  const files = [
    join(process.cwd(), "src", "app", "api", "cron", "low-stock", "route.ts"),
    join(process.cwd(), "src", "app", "api", "cron", "briefing", "route.ts"),
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /checkNotificationGate/, `${file} must gate before sending`);
    assert.match(source, /recordNotificationOutcome/, `${file} must record what the provider did`);
    // The gate must be consulted before the send, not after.
    const gateAt = source.indexOf("checkNotificationGate");
    const sendAt = source.indexOf("sendWhatsAppMessage(");
    assert.ok(gateAt !== -1 && sendAt !== -1);
    assert.ok(gateAt < sendAt, `${file} must gate before it sends`);
    // And a suppression must return a reason rather than reporting a delivery.
    assert.match(source, /suppressed_because/, `${file} must explain a suppression`);
  }
});

test("the low-stock digest does not send an empty list", () => {
  const source = readFileSync(join(process.cwd(), "src", "app", "api", "cron", "low-stock", "route.ts"), "utf8");
  assert.match(source, /nothing-to-send/);
});
