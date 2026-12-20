import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * Pre-order notification governance (20261217130000_nextvo_preorder_notifications.sql)
 * against a real Postgres.
 *
 * The gate and the record functions predate this migration; what Part 4 adds is the
 * order link, the channel, the six new rules and the configured "waiting to be ordered"
 * window. These cases prove the new surface without re-proving the old one (covered by
 * tests/sql/db-step4.test.ts):
 *
 *   * every kind the pre-order senders use has a rule row — the gate raises without one,
 *   * a refusal is recorded against the order it belongs to,
 *   * an outcome is recorded against the order, on the channel it was sent through,
 *   * the service role can still call both functions after the drop-and-recreate,
 *   * the not-ordered window lands in the existing settings key with a sane default.
 */

let h: Harness;

const ADMIN = "e0000000-0000-4000-8000-000000000001";
const CUSTOMER = "e0000000-0000-4000-8000-000000000003";
const ORDER = "e1000000-0000-4000-8000-000000000001";

const asAdmin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asCustomer = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", CUSTOMER, sql, params, {});
const asService = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("service_role", null, sql, params);

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'notify-admin@nextvo.test'), ($2,'notify-shopper@nextvo.test')`,
    [ADMIN, CUSTOMER],
  );
  await h.raw(
    `insert into public.orders (id, tracking_code, customer_name, payment_status) values ($1,'NVNOT0001','A Customer','paid')`,
    [ORDER],
  );
});

after(async () => {
  await h?.close();
});

test("every pre-order notification kind has a rule row, and the gate reads it", async () => {
  const expected = [
    "preorder_admin_alert",
    "preorder_admin_digest",
    "preorder_arrived_update",
    "preorder_payment_confirmed",
    "preorder_tracking_update",
    "preorder_transit_update",
  ];
  const rows = await h.raw<{ kind: string; enabled: boolean }>(
    `select kind, enabled from public.nextvo_notification_rules where kind like 'preorder_%' order by kind`,
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    expected,
    "the six kinds the senders use are all seeded",
  );
  assert.ok(
    rows.every((row) => row.enabled),
    "every rule starts enabled — a rule that arrives disabled would silently never send",
  );
});

test("an unknown kind still raises: a sender cannot bypass the rules by inventing one", async () => {
  await assert.rejects(
    () => asService(`select * from public.nextvo_notification_gate('made_up_kind', 'k', now())`),
    /No notification rule is configured/,
  );
});

test("a held message is recorded against the order it belongs to", async () => {
  // quiet hours for the digest run 22:00–06:00 Lagos; 23:00 Lagos is inside them.
  const held = new Date("2026-12-05T22:30:00Z"); // 23:30 Lagos
  const result = await asService<{ allowed: boolean; reason: string }>(
    `select * from public.nextvo_notification_gate('preorder_admin_digest', 'held-key', $1::timestamptz, $2::uuid)`,
    [held.toISOString(), ORDER],
  );
  assert.equal(result[0].allowed, false, "quiet hours hold the digest");
  assert.equal(result[0].reason, "skipped_quiet");

  const [row] = await h.raw<{ order_id: string | null; channel: string | null; status: string }>(
    `select order_id, channel, status from public.nextvo_notification_log
     where dedup_key = 'held-key'`,
  );
  assert.equal(row.order_id, ORDER, "the hold is attached to the order, so its history page can show it");
  assert.equal(row.channel, "whatsapp");
  assert.equal(row.status, "skipped_quiet");
});

test("an outcome is recorded against the order, on the channel it was sent through", async () => {
  await asService(
    `select public.nextvo_notification_record('preorder_tracking_update', 'sent-key', 'sent', null, now(), $1::uuid, 'whatsapp')`,
    [ORDER],
  );
  const [row] = await h.raw<{ order_id: string | null; channel: string | null; status: string; schedule_kind: string }>(
    `select order_id, channel, status, schedule_kind from public.nextvo_notification_log where dedup_key = 'sent-key'`,
  );
  assert.equal(row.order_id, ORDER);
  assert.equal(row.channel, "whatsapp");
  assert.equal(row.status, "sent");
  assert.equal(row.schedule_kind, "preorder_tracking_update");
});

test("the old five-argument record call still resolves, defaulting the order to null", async () => {
  const rows = await asService<{ id: number }>(
    `select public.nextvo_notification_record('low_stock_digest', 'legacy-key', 'sent', 'count=1', now()) as id`,
  );
  assert.ok(Number(rows[0].id) > 0, "existing cron callers keep working unchanged");
  const [row] = await h.raw<{ order_id: string | null }>(
    `select order_id from public.nextvo_notification_log where dedup_key = 'legacy-key'`,
  );
  assert.equal(row.order_id, null, "a digest belongs to no order");
});

test("the service role can call both functions after the drop-and-recreate; nobody else can", async () => {
  // The grants were part of the recreate: without them every cron would fail with
  // permission denied the first time it ran.
  await asService(`select public.nextvo_notification_gate('preorder_admin_alert', 'grant-probe', now())`);
  await asService(
    `select public.nextvo_notification_record('preorder_admin_alert', 'grant-probe', 'sent', null, now())`,
  );

  await assert.rejects(
    () => asCustomer(`select * from public.nextvo_notification_gate('preorder_admin_alert', 'x', now())`),
    /permission denied|42501/,
    "a customer session cannot ask the gate",
  );
  await assert.rejects(
    () => asCustomer(`select public.nextvo_notification_record('preorder_admin_alert', 'x', 'sent', null, now())`),
    /permission denied|42501/,
    "a customer session cannot record an outcome",
  );
});

test("the not-ordered window lives in the existing settings key with a safe default", async () => {
  const [row] = await h.raw<{ value: Record<string, unknown> }>(
    `select value from public.nextvo_store_settings where key = 'preorder'`,
  );
  assert.ok(row, "the preorder settings row exists");
  assert.equal(row.value.not_ordered_days, 3, "the migration seeds the default window");
  assert.ok(row.value.sales_threshold !== undefined, "the threshold written by Part 2 is untouched");
});

test("the rules themselves stay admin-tunable and invisible to everyone else", async () => {
  const visible = await asAdmin<{ kind: string }>(
    `select kind from public.nextvo_notification_rules where kind like 'preorder_%'`,
  );
  assert.ok(visible.length >= 6, "an admin sees the rules");

  const customerRows = await asCustomer<{ kind: string }>(
    `select kind from public.nextvo_notification_rules where kind like 'preorder_%'`,
  );
  assert.equal(customerRows.length, 0, "RLS keeps the rules out of a customer session");

  // An admin really can tune a rule (the settings screen depends on it) — and the
  // update is restored here so no later case inherits a disabled kind.
  await asAdmin(
    `update public.nextvo_notification_rules set enabled = false where kind = 'preorder_payment_confirmed'`,
  );
  const [tuned] = await asAdmin<{ enabled: boolean }>(
    `select enabled from public.nextvo_notification_rules where kind = 'preorder_payment_confirmed'`,
  );
  assert.equal(tuned.enabled, false, "the tune policy lets an admin switch a rule off");
  await asAdmin(`update public.nextvo_notification_rules set enabled = true where kind = 'preorder_payment_confirmed'`);

  await assert.rejects(
    () =>
      asCustomer(
        `insert into public.nextvo_notification_rules (kind, label) values ('preorder_fake', 'Not a real rule')`,
      ),
    /permission denied|42501/,
    "a customer session cannot invent a rule",
  );
});
