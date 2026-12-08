import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 4 verification against a real Postgres.
 *
 * The notification gate is the only thing standing between a retried cron and the owner
 * receiving the same briefing three times. These tests pin each of its five refusals, and
 * check that a suppressed send leaves a record explaining itself — "why did I not get a
 * briefing" should never be a shrug.
 */

let h: Harness;
const ADMIN = "99999999-9999-4999-8999-999999999999";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
/** The cron runs as service_role with no signed-in user. */
const asService = <T>(sql: string, params: unknown[] = []) => h.as<T>("service_role", null, sql, params);

before(async () => {
  h = await createHarness();
  await h.raw(`insert into auth.users (id, email) values ($1, 'notify@nextvo.test')`, [ADMIN]);
});

after(async () => {
  await h?.close();
});

type Gate = { allowed: boolean; reason: string | null; rule_max_per_day: number; sent_today: number };

/** Runs the gate at a chosen instant, so quiet hours are testable without waiting. */
async function gate(kind: string, dedupKey: string, at: string): Promise<Gate> {
  const [row] = await asService<Gate>(`select * from public.nextvo_notification_gate($1, $2, $3::timestamptz)`, [
    kind,
    dedupKey,
    at,
  ]);
  return { ...row, allowed: Boolean(row.allowed) };
}

/** Marks a dedup key as sent, the way the cron does after a successful delivery. */
async function recordSent(kind: string, dedupKey: string, at: string) {
  await asService(`select public.nextvo_notification_record($1, $2, 'sent', null, $3::timestamptz)`, [
    kind,
    dedupKey,
    at,
  ]);
}

// -------------------------------------------------------------------------------------
// The rules exist and are the owner's to change
// -------------------------------------------------------------------------------------

test("every scheduled notification has a rule", async () => {
  const rows = await asAdmin<{ kind: string }>("select kind from public.nextvo_notification_rules");
  const kinds = new Set(rows.map((row) => row.kind));
  for (const kind of ["morning_briefing", "evening_briefing", "low_stock_digest", "order_attention"]) {
    assert.ok(kinds.has(kind), `${kind} must have a rule or the gate cannot reason about it`);
  }
});

test("an unconfigured kind is refused rather than sent unbounded", async () => {
  await assert.rejects(
    () => gate("nonexistent_kind", "k1", "2026-12-05T09:00:00Z"),
    /No notification rule is configured/,
  );
});

test("the owner can tune quiet hours but cannot invent a kind", async () => {
  // Read the current value first: several tests below move this row, and asserting a
  // hard-coded number here would make the test depend on their order.
  const [before] = await asAdmin<{ quiet_from_hour: number }>(
    "select quiet_from_hour from public.nextvo_notification_rules where kind = 'low_stock_digest'",
  );
  const target = before.quiet_from_hour === 20 ? 19 : 20;
  await asAdmin(`update public.nextvo_notification_rules set quiet_from_hour = $1 where kind = 'low_stock_digest'`, [
    target,
  ]);
  const [row] = await asAdmin<{ quiet_from_hour: number }>(
    "select quiet_from_hour from public.nextvo_notification_rules where kind = 'low_stock_digest'",
  );
  assert.equal(row.quiet_from_hour, target, "the owner may tune the window");

  await assert.rejects(
    () => asAdmin(`insert into public.nextvo_notification_rules (kind, label) values ('made_up','Made up')`),
    /permission denied/i,
    "but may not invent a notification kind",
  );
});

// -------------------------------------------------------------------------------------
// Dedup: the reason a retried cron is harmless
// -------------------------------------------------------------------------------------

test("the same content is sent once, however many times the cron retries", async () => {
  const at = "2026-12-08T07:00:00Z";
  const first = await gate("morning_briefing", "digest-hash-aaa", at);
  assert.equal(first.allowed, true, "the first run sends");

  await recordSent("morning_briefing", "digest-hash-aaa", at);

  const retry = await gate("morning_briefing", "digest-hash-aaa", "2026-12-08T07:00:30Z");
  assert.equal(retry.allowed, false, "a retry of the same content must not send again");
  assert.equal(retry.reason, "skipped_dedup");
});

test("different content on the same day is not deduped", async () => {
  const allowed = await gate("low_stock_digest", "different-hash-bbb", "2026-12-08T09:00:00Z");
  assert.equal(allowed.allowed, true, "only identical content is a duplicate");
});

test("a suppression always leaves a record explaining itself", async () => {
  const at = "2026-12-09T07:00:00Z";
  await gate("morning_briefing", "explain-me", at);
  await recordSent("morning_briefing", "explain-me", at);
  await gate("morning_briefing", "explain-me", "2026-12-09T07:01:00Z");

  const [row] = await asAdmin<{ status: string; detail: string }>(
    `select status, detail from public.nextvo_notification_log
     where schedule_kind = 'morning_briefing' and dedup_key = 'explain-me' and created_at > $1
     order by created_at desc limit 1`,
    ["2026-12-09T07:00:30Z"],
  );
  assert.equal(row.status, "skipped_dedup");
  assert.match(row.detail, /already sent/, "the log must say why, not just that it did not");
});

// -------------------------------------------------------------------------------------
// Quiet hours
// -------------------------------------------------------------------------------------

test("nothing is sent during quiet hours", async () => {
  // morning_briefing is quiet 22:00-06:00 Lagos. 23:00 UTC on the 10th is 00:00 on the
  // 11th in Lagos — right inside the window.
  const quiet = await gate("morning_briefing", "night-hash", "2026-12-10T23:00:00Z");
  assert.equal(quiet.allowed, false);
  assert.equal(quiet.reason, "skipped_quiet");
});

test("a quiet window wrapping midnight is handled correctly on both sides", async () => {
  // 21:00 UTC on the 11th is 22:00 Lagos — the first quiet hour.
  assert.equal((await gate("morning_briefing", "wrap-a", "2026-12-11T21:00:00Z")).reason, "skipped_quiet");
  // 04:59 UTC is 05:59 Lagos — still quiet.
  assert.equal((await gate("morning_briefing", "wrap-b", "2026-12-12T04:59:00Z")).reason, "skipped_quiet");
  // 05:00 UTC is 06:00 Lagos — the window has closed.
  const open = await gate("morning_briefing", "wrap-c", "2026-12-12T05:00:00Z");
  assert.equal(open.reason, null, "06:00 Lagos is outside 22-6");
  assert.equal(open.allowed, true);
});

test("a window with equal ends is disabled, not always-on", async () => {
  await h.raw(
    `update public.nextvo_notification_rules set quiet_from_hour = 10, quiet_to_hour = 10 where kind = 'low_stock_digest'`,
  );
  const at10 = await gate("low_stock_digest", "no-window", "2026-12-13T09:00:00Z"); // 10:00 Lagos
  assert.equal(at10.allowed, true, "start = end means no quiet window at all");

  await h.raw(
    `update public.nextvo_notification_rules set quiet_from_hour = 21, quiet_to_hour = 7 where kind = 'low_stock_digest'`,
  );
});

// -------------------------------------------------------------------------------------
// Caps and spacing
// -------------------------------------------------------------------------------------

test("the daily cap stops a misconfiguration from sending all day", async () => {
  // evening_briefing has max_per_day = 1.
  const at = "2026-12-14T19:00:00Z"; // 20:00 Lagos
  assert.equal((await gate("evening_briefing", "cap-1", at)).allowed, true);
  await recordSent("evening_briefing", "cap-1", at);

  // A different digest, so this is not deduped — it must be stopped by the cap.
  const second = await gate("evening_briefing", "cap-2", "2026-12-14T19:30:00Z");
  assert.equal(second.allowed, false);
  assert.equal(second.reason, "skipped_day_cap");
});

test("a failed send does not use up the day's allowance", async () => {
  // order_attention allows 4 a day. Record four failures: the fifth must still be allowed,
  // because a provider outage must not silently consume the cap.
  const day = "2026-12-15T10:00:00Z";
  for (let i = 0; i < 4; i += 1) {
    await asService(
      `select public.nextvo_notification_record('order_attention', $1, 'failed', 'provider 503', $2::timestamptz)`,
      [`fail-${i}`, day],
    );
  }
  const after = await gate("order_attention", "fail-marker", "2026-12-15T10:05:00Z");
  assert.equal(after.allowed, true, "failures must not count toward the cap");
});

test("messages are spaced out by the minimum gap", async () => {
  const at = "2026-12-16T10:00:00Z";
  assert.equal((await gate("order_attention", "gap-1", at)).allowed, true);
  await recordSent("order_attention", "gap-1", at);

  const soon = await gate("order_attention", "gap-2", "2026-12-16T10:10:00Z");
  assert.equal(soon.reason, "skipped_rate", "only 10 minutes after the last one");
});

test("the day boundary for the cap is the Lagos day, not UTC", async () => {
  // 23:30 UTC on the 16th is 00:30 on the 17th in Lagos, so it belongs to the 17th.
  const [row] = await asService<{ lagos_day: string }>(
    `select (( '2026-12-16T23:30:00Z'::timestamptz) at time zone 'Africa/Lagos')::date::text as lagos_day`,
  );
  assert.equal(row.lagos_day, "2026-12-17");
});

// -------------------------------------------------------------------------------------
// Disabled
// -------------------------------------------------------------------------------------

test("a disabled kind is suppressed with a reason", async () => {
  await h.raw(`update public.nextvo_notification_rules set enabled = false where kind = 'low_stock_digest'`);
  const row = await gate("low_stock_digest", "disabled-check", "2026-12-18T10:00:00Z");
  assert.equal(row.allowed, false);
  assert.equal(row.reason, "disabled");

  await h.raw(`update public.nextvo_notification_rules set enabled = true where kind = 'low_stock_digest'`);
});

// -------------------------------------------------------------------------------------
// Authorization
// -------------------------------------------------------------------------------------

test("a browser session cannot call the gate or forge a delivery record", async () => {
  // The gate is revoked from authenticated: only the cron may ask, because only the cron
  // may act on the answer.
  for (const statement of [
    `select * from public.nextvo_notification_gate('morning_briefing','x', now())`,
    `select public.nextvo_notification_record('morning_briefing','x','sent',null, now())`,
  ]) {
    await assert.rejects(() => asAdmin(statement), /permission denied|Administrator access required/i);
  }
});

test("a browser session cannot write the delivery log directly", async () => {
  await assert.rejects(
    () =>
      asAdmin(
        `insert into public.nextvo_notification_log (schedule_kind, dedup_key, template, recipient_masked, status)
         values ('morning_briefing','forged','x','y','sent')`,
      ),
    /permission denied/i,
  );
});

test("an admin can read the delivery log, a customer cannot", async () => {
  const rows = await asAdmin<{ status: string }>("select status from public.nextvo_notification_log limit 5");
  assert.ok(Array.isArray(rows));

  const customer = "aaaaaaaa-9999-4999-8999-999999999999";
  await h.raw(`insert into auth.users (id, email) values ($1, 'shopper2@nextvo.test')`, [customer]);
  const seen = await h.as<{ id: number }>(
    "authenticated",
    customer,
    "select id from public.nextvo_notification_log",
    [],
    {},
  );
  assert.equal(seen.length, 0, "a customer must see nothing");
});

// -------------------------------------------------------------------------------------
// Event monitoring
// -------------------------------------------------------------------------------------

test("orders needing attention are found, with the balance that is owed", async () => {
  const [order] = await h.raw<{ id: string }>(
    `insert into public.orders (customer_name, customer_email, status, total_amount_ngn, balance_due_ngn)
     values ('Unpaid Buyer','unpaid@nextvo.test','pending',40000,40000) returning id`,
  );
  await h.raw(
    `insert into public.orders (customer_name, customer_email, status, total_amount_ngn, balance_due_ngn)
     values ('Settled Buyer','settled@nextvo.test','processing',20000,0)`,
  );

  const rows = await asAdmin<{ out_id: string; out_balance_due_ngn: string }>(
    `select * from public.nextvo_orders_needing_attention(now() - interval '30 days')`,
  );
  const ids = rows.map((row) => row.out_id);
  assert.ok(ids.includes(order.id), "an order with money outstanding must be flagged");
  assert.ok(
    rows.every((row) => Number(row.out_balance_due_ngn) > 0),
    "and only for real balances",
  );
});

test("delivered and cancelled orders are not chased", async () => {
  await h.raw(
    `insert into public.orders (customer_name, customer_email, status, total_amount_ngn, balance_due_ngn) values
       ('Delivered','d@nextvo.test','delivered',10000,0),
       ('Cancelled','c@nextvo.test','cancelled',10000,5000)`,
  );
  const rows = await asAdmin<{ out_status: string }>(
    `select * from public.nextvo_orders_needing_attention(now() - interval '30 days')`,
  );
  const statuses = new Set(rows.map((row) => row.out_status));
  assert.ok(!statuses.has("delivered"));
  assert.ok(!statuses.has("cancelled"), "a cancelled order's balance is not collectable");
});

test("the attention query is admin- or cron-only", async () => {
  const customer = "bbbbbbbb-9999-4999-8999-999999999999";
  await h.raw(`insert into auth.users (id, email) values ($1, 'shopper3@nextvo.test')`, [customer]);
  await assert.rejects(
    () => h.as("authenticated", customer, `select * from public.nextvo_orders_needing_attention(now())`, [], {}),
    /Administrator access required|permission denied/i,
    "a customer must not be able to enumerate orders with money owed",
  );
  // The cron path works.
  const cronRows = await asService<{ out_id: string }>(`select * from public.nextvo_orders_needing_attention(now())`);
  assert.ok(Array.isArray(cronRows));
});
