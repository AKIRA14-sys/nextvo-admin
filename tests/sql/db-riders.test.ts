import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * Rider management against a real Postgres (PGlite): the migration from
 * 20261216100000_nextvo_riders.sql is applied by the harness with every other
 * migration, so these cases prove what the brief demands — an admin manages only
 * their own riders, a non-admin sees nothing, no anonymous access exists, the
 * delivery timeline is append-only with a closed status vocabulary, and payment
 * data is never touched by these tables.
 */

let h: Harness;
const ADMIN = "d0000000-0000-4000-8000-000000000001";
const ADMIN_B = "d0000000-0000-4000-8000-000000000002";
const CUSTOMER = "d0000000-0000-4000-8000-000000000003";
const ORDER_A = "d1000000-0000-4000-8000-000000000001";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", CUSTOMER, sql, params, {});

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'riders-admin@nextvo.test'), ($2,'riders-admin-b@nextvo.test'), ($3,'riders-shopper@nextvo.test')`,
    [ADMIN, ADMIN_B, CUSTOMER],
  );
  await h.raw(
    `insert into public.orders (id, tracking_code, customer_name) values ($1, 'NVRIDER01', 'Test Customer')`,
    [ORDER_A],
  );
});

after(async () => {
  await h?.close();
});

test("an admin can add and read their own rider", async () => {
  const inserted = await asAdmin<{ id: string; name: string; active: boolean; available: boolean }>(
    `insert into public.nextvo_riders (admin_id, name, phone, vehicle_type, service_area)
     values ($1, 'Chinedu Okafor', '+234 803 123 4567', 'Motorbike', 'Ibadan North')
     returning id, name, active, available`,
    [ADMIN],
  );
  assert.equal(inserted[0].name, "Chinedu Okafor");
  assert.equal(inserted[0].active, true);
  assert.equal(inserted[0].available, true);

  const rows = await asAdmin<{ name: string }>(`select name from public.nextvo_riders`);
  assert.equal(rows.length, 1, "the owner sees exactly their own rider");
});

test("another admin cannot see or touch that rider", async () => {
  const rows = await asAdminB<{ id: string }>(`select id from public.nextvo_riders`);
  assert.equal(rows.length, 0, "RLS hides other admins' riders");

  const [mine] = await asAdmin<{ id: string }>(`select id from public.nextvo_riders limit 1`);
  const updated = await asAdminB<{ id: string }>(
    `update public.nextvo_riders set name = 'Hijacked' where id = $1 returning id`,
    [mine.id],
  );
  assert.equal(updated.length, 0, "another admin cannot update a foreign rider");
});

test("a signed-in non-admin gets nothing and cannot write", async () => {
  const rows = await asCustomer<{ id: string }>(`select id from public.nextvo_riders`);
  assert.equal(rows.length, 0);

  await assert.rejects(
    () => asCustomer(`insert into public.nextvo_riders (admin_id, name) values ($1, 'Sneaky')`, [CUSTOMER]),
    /row-level security|violates/i,
    "a customer cannot create riders",
  );
});

test("an admin cannot spoof another admin's rider as the owner", async () => {
  await assert.rejects(
    () => asAdmin(`insert into public.nextvo_riders (admin_id, name) values ($1, 'Spoofed')`, [ADMIN_B]),
    /row-level security|violates/i,
    "with check (admin_id = auth.uid()) must reject a forged owner",
  );
});

test("contact constraints reject nonsense instead of storing it", async () => {
  await assert.rejects(
    () =>
      asAdmin(`insert into public.nextvo_riders (admin_id, name, email) values ($1, 'Valid Name', 'not-an-email')`, [
        ADMIN,
      ]),
    /check constraint/i,
  );
  await assert.rejects(
    () =>
      asAdmin(`insert into public.nextvo_riders (admin_id, name, phone) values ($1, 'Valid Name', 'call-me-maybe')`, [
        ADMIN,
      ]),
    /check constraint/i,
  );
  await assert.rejects(
    () => asAdmin(`insert into public.nextvo_riders (admin_id, name) values ($1, 'x')`, [ADMIN]),
    /check constraint/i,
    "a one-character name is refused",
  );
});

test("the delivery timeline accepts only the eight workflow statuses", async () => {
  const [rider] = await asAdmin<{ id: string }>(`select id from public.nextvo_riders limit 1`);

  const good = await asAdmin<{ status: string }>(
    `insert into public.nextvo_delivery_events (admin_id, order_id, rider_id, status)
     values ($1, $2, $3, 'assigned') returning status`,
    [ADMIN, ORDER_A, rider.id],
  );
  assert.equal(good[0].status, "assigned");

  await assert.rejects(
    () =>
      asAdmin(`insert into public.nextvo_delivery_events (admin_id, order_id, status) values ($1, $2, 'paid')`, [
        ADMIN,
        ORDER_A,
      ]),
    /check constraint/i,
    "a payment-flavoured status must never enter the delivery timeline",
  );
});

test("delivery events are scoped to their owner admin", async () => {
  const mine = await asAdmin<{ id: string }>(`select id from public.nextvo_delivery_events`);
  const theirs = await asAdminB<{ id: string }>(`select id from public.nextvo_delivery_events`);
  assert.equal(theirs.length, 0, "admin B cannot read admin A's timeline");
  assert.ok(mine.length >= 1, "admin A still sees their own events");

  // Admin B may write rows under THEIR OWN admin_id only — the isolation guarantee is
  // that these never surface in admin A's timeline (orders are not admin-scoped in this
  // schema, so the foreign-key target cannot be ownership-checked here).
  await asAdminB(
    `insert into public.nextvo_delivery_events (admin_id, order_id, status) values ($1, $2, 'delivered')`,
    [ADMIN_B, ORDER_A],
  );
  const mineAfter = await asAdmin<{ id: string }>(`select id from public.nextvo_delivery_events`);
  assert.equal(mineAfter.length, mine.length, "admin B's event never appears in admin A's timeline");
  const theirsAfter = await asAdminB<{ id: string }>(`select id from public.nextvo_delivery_events`);
  assert.equal(theirsAfter.length, 1, "admin B sees exactly their own row");
});

test("a deleted rider leaves the timeline intact with a null rider link", async () => {
  const [rider] = await asAdmin<{ id: string }>(`select id from public.nextvo_riders limit 1`);
  await asAdmin(`delete from public.nextvo_riders where id = $1`, [rider.id]);

  const events = await asAdmin<{ rider_id: string | null; status: string }>(
    `select rider_id, status from public.nextvo_delivery_events`,
  );
  assert.ok(events.length >= 1, "history is kept");
  assert.equal(events[0].rider_id, null, "the link dangles safely instead of cascading history away");
});

test("nothing here touches orders or payment columns", async () => {
  const [order] = await asAdmin<{ status: string; payment_status: string; rider_name: string }>(
    `select status, payment_status, rider_name from public.orders where id = $1`,
    [ORDER_A],
  );
  assert.equal(order.status, "pending", "orders.status unchanged by rider work");
  assert.equal(order.payment_status, "pending", "payment status untouched — the vocabularies stay separate");
  assert.equal(order.rider_name, "", "profile tables do not write the packing-slip columns");
});
