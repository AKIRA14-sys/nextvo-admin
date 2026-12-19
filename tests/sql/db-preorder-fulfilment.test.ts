import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * Pre-order fulfilment and tracking (20261217120000_nextvo_preorder_fulfilment_admin.sql)
 * against a real Postgres. The harness applies every migration in filename order, so these
 * cases prove what Part 3 of the brief demands:
 *
 *   * the status transition matrix is the single source of truth and illegal moves are
 *     refused with the legal ones listed,
 *   * only the payment ledger may confirm a pre-order, and only a non-admin session that
 *     says so explicitly may cancel, refund or deliver,
 *   * tracking numbers and URLs are validated before they are stored, and the history
 *     records only what actually changed,
 *   * supplier cost and profit stay behind the admin gate, and the event log stays
 *     append-only.
 *
 * The API layer on top of these functions is covered by source contracts in
 * tests/preorder-fulfilment.test.ts; this file proves the database behaviour they rely on.
 */

let h: Harness;

const ADMIN = "e0000000-0000-4000-8000-000000000001";
const CUSTOMER = "e0000000-0000-4000-8000-000000000003";
const ORDER = "e1000000-0000-4000-8000-000000000001";
const ORDER_B = "e1000000-0000-4000-8000-000000000002";

const asAdmin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asCustomer = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", CUSTOMER, sql, params, {});
const asAnon = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => h.as<T>("anon", null, sql, params);

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'fulfil-admin@nextvo.test'), ($2,'fulfil-shopper@nextvo.test')`,
    [ADMIN, CUSTOMER],
  );
  await h.raw(
    `insert into public.orders (id, tracking_code, customer_name, payment_status) values
       ($1,'NVFUL0001','A Customer','paid'),
       ($2,'NVFUL0002','B Customer','pending')`,
    [ORDER, ORDER_B],
  );
});

after(async () => {
  await h?.close();
});

/** Seeds a pre-order product and returns its id. Owner context: products RLS has no policy. */
async function seedPreorderProduct(slug: string): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.products (slug, name, price_ngn, stock_quantity, active, fulfilment_type,
                                  preorder_delivery_min_days, preorder_delivery_max_days, preorder_message)
     values ($1, $2, 21999, 3, true, 'pre_order', 14, 25, 'Ships from overseas.') returning id`,
    [slug, slug.toUpperCase()],
  );
  return row.id;
}

/** Seeds an order item on ORDER and returns the item id. */
async function seedItem(productId: string, orderId = ORDER): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.order_items (order_id, product_id, product_name, unit_price_ngn, quantity, line_total_ngn)
     values ($1, $2, 'Pre-order Widget', 21999, 1, 21999) returning id`,
    [orderId, productId],
  );
  return row.id;
}

/** The fulfilment snapshot the capture trigger wrote for an item. */
async function fulfilmentOf(itemId: string): Promise<Record<string, unknown>> {
  const [row] = await h.raw<Record<string, unknown>>(
    `select * from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [itemId],
  );
  return row;
}

/** Marks the order as genuinely paid in the ledger — the only payment truth that counts. */
async function markPaid(orderId: string): Promise<void> {
  await h.raw(
    `insert into public.nextvo_verified_payments
       (order_id, provider, payment_reference, amount, currency_code, payment_method, status, verified_at)
     values ($1, 'paystack', $2, 21999, 'NGN', 'card', 'verified', now())
     on conflict (provider, payment_reference) do nothing`,
    [orderId, `ref-${orderId}`],
  );
}

const setStatus = <T = Record<string, unknown>>(
  itemId: string,
  status: string | null,
  confirm = false,
  note?: string,
) =>
  asAdmin<T>("select public.nextvo_admin_set_fulfilment_status($1, $2, $3, $4) as result", [
    itemId,
    status,
    note ?? null,
    confirm,
  ]);

// -------------------------------------------------------------------------------------
// Transition matrix
// -------------------------------------------------------------------------------------

test("the transition matrix is seeded with a forward pipeline, two-way delay and a refundable cancel", async () => {
  const rows = await h.raw<{ from_status: string; to_status: string }>(
    `select from_status, to_status from public.nextvo_preorder_status_transitions`,
  );
  const pairs = new Set(rows.map((row) => `${row.from_status}->${row.to_status}`));

  assert.ok(pairs.has("waiting_to_order->ordered_from_supplier"));
  assert.ok(pairs.has("ordered_from_supplier->awaiting_supplier_dispatch"));
  assert.ok(pairs.has("awaiting_supplier_dispatch->in_transit_from_china"));
  assert.ok(pairs.has("in_transit_from_china->arrived_in_nigeria"));
  assert.ok(pairs.has("arrived_in_nigeria->with_speedaf"));
  assert.ok(pairs.has("with_speedaf->out_for_delivery"));
  assert.ok(pairs.has("out_for_delivery->delivered"));

  // Delay may be entered from every working state and left again for every working state.
  const working = [
    "preorder_confirmed",
    "waiting_to_order",
    "ordered_from_supplier",
    "awaiting_supplier_dispatch",
    "in_transit_from_china",
    "arrived_in_nigeria",
    "with_speedaf",
    "out_for_delivery",
  ];
  for (const state of working) {
    assert.ok(pairs.has(`${state}->delayed`), `${state} should be able to become delayed`);
    assert.ok(pairs.has(`delayed->${state}`), `delayed should be able to return to ${state}`);
  }

  assert.ok(pairs.has("cancelled->refunded"));
  assert.ok(!rows.some((row) => row.from_status === row.to_status), "no self-transitions");
  assert.ok(!rows.some((row) => row.from_status === "delivered"), "delivered is terminal");
});

test("only an admin session may change the matrix", async () => {
  await assert.rejects(
    () =>
      asCustomer(`insert into public.nextvo_preorder_status_transitions (from_status, to_status)
                      values ('delivered', 'waiting_to_order')`),
    /permission denied|row-level security|42501/,
    "a customer session may not extend the matrix",
  );
  const forged = await h.raw<{ count: number }>(
    `select count(*)::int as count from public.nextvo_preorder_status_transitions where from_status = 'delivered'`,
  );
  assert.equal(forged[0].count, 0, "nothing was inserted");

  await assert.rejects(
    () =>
      asAnon(
        `update public.nextvo_preorder_status_transitions set to_status = 'delivered' where from_status = 'waiting_to_order'`,
      ),
    /permission denied|row-level security|42501/,
    "anon may not rewrite the matrix",
  );
  const afterAnon = await h.raw<{ to_status: string }>(
    `select to_status from public.nextvo_preorder_status_transitions where from_status = 'waiting_to_order'`,
  );
  assert.equal(afterAnon[0].to_status, "ordered_from_supplier", "anon must not rewrite the matrix");
});

// -------------------------------------------------------------------------------------
// set_fulfilment_status
// -------------------------------------------------------------------------------------

test("only an admin may call the status function", async () => {
  const productId = await seedPreorderProduct("fulfil-gate");
  const itemId = await seedItem(productId);

  await assert.rejects(
    () => asAnon("select public.nextvo_admin_set_fulfilment_status($1, 'waiting_to_order', null, false)", [itemId]),
    /permission denied|42501/,
  );
  await assert.rejects(
    () => asCustomer("select public.nextvo_admin_set_fulfilment_status($1, 'waiting_to_order', null, false)", [itemId]),
    /permission denied|42501|administrator access required/i,
  );
});

test("a pre-order line only confirms once the payment ledger says verified", async () => {
  const productId = await seedPreorderProduct("fulfil-confirm");
  const itemId = await seedItem(productId);

  // Nothing in the ledger: `preorder_confirmed` must be refused, and cancellation must
  // still be available so an unpaid order can be stopped.
  await assert.rejects(() => setStatus(itemId, "preorder_confirmed"), /no verified payment|not paid|only the payment/i);
  const cancelledUnpaid = await setStatus<{ result: { to_status: string; from_status: string | null } }>(
    itemId,
    "cancelled",
    true,
    "stockout",
  );
  assert.equal(cancelledUnpaid[0].result.to_status, "cancelled");
  assert.equal(cancelledUnpaid[0].result.from_status, null, "it moved out of the unconfirmed state");

  // The ledger says paid. A line seeded AFTER that payment keeps a null status (the
  // confirm trigger only touches rows that exist when the payment lands), so the
  // function's own confirmation path is what confirms it.
  await markPaid(ORDER);
  const productId2 = await seedPreorderProduct("fulfil-confirm-2");
  const itemId2 = await seedItem(productId2);
  const confirmed = await setStatus<{ result: { to_status: string; from_status: string | null } }>(
    itemId2,
    "preorder_confirmed",
  );
  assert.equal(confirmed[0].result.to_status, "preorder_confirmed");
  assert.equal(confirmed[0].result.from_status, null);
  const row = await fulfilmentOf(itemId2);
  assert.equal(row.status, "preorder_confirmed");

  const events = await h.raw<{ event_type: string; actor_id: string | null }>(
    `select event_type, actor_id from public.nextvo_order_fulfilment_events
     where order_item_id = $1 order by created_at, seq`,
    [itemId2],
  );
  assert.deepEqual(
    events.map((event) => event.event_type),
    ["preorder_confirmed", "status_changed"],
    "confirmation writes both its own event and the status change",
  );
  assert.ok(
    events.every((event) => event.actor_id === ADMIN),
    "both events carry the acting admin",
  );
});

test("an illegal transition is refused and the error lists the legal ones", async () => {
  await markPaid(ORDER);
  const productId = await seedPreorderProduct("fulfil-illegal");
  const itemId = await seedItem(productId);
  await setStatus(itemId, "preorder_confirmed");
  await setStatus(itemId, "waiting_to_order");

  await assert.rejects(
    () => setStatus(itemId, "with_speedaf"),
    (error: unknown) => {
      const message = String(error);
      assert.match(message, /cannot move from/i);
      assert.match(message, /ordered_from_supplier/, "the legal next statuses are named");
      return true;
    },
  );

  // …and the state did not move.
  const row = await fulfilmentOf(itemId);
  assert.equal(row.status, "waiting_to_order");
});

test("a legal move succeeds and records who changed it and when", async () => {
  await markPaid(ORDER);
  const productId = await seedPreorderProduct("fulfil-legal");
  const itemId = await seedItem(productId);
  await setStatus(itemId, "preorder_confirmed");
  await setStatus(itemId, "waiting_to_order", false, "supplier quote requested");
  const moved = await setStatus<{ result: { to_status: string; from_status: string } }>(
    itemId,
    "ordered_from_supplier",
  );
  assert.equal(moved[0].result.from_status, "waiting_to_order");
  assert.equal(moved[0].result.to_status, "ordered_from_supplier");

  const [noted] = await h.raw<{
    from_status: string;
    to_status: string;
    actor_id: string;
    detail: Record<string, unknown>;
    created_at: string;
  }>(
    `select from_status, to_status, actor_id, detail, created_at
     from public.nextvo_order_fulfilment_events
     where order_item_id = $1 and event_type = 'status_changed' and detail ? 'note'
     order by created_at desc, seq desc limit 1`,
    [itemId],
  );
  assert.equal(noted.from_status, "preorder_confirmed");
  assert.equal(noted.to_status, "waiting_to_order");
  assert.equal(noted.actor_id, ADMIN);
  assert.equal(noted.detail.note, "supplier quote requested");
  assert.ok(noted.created_at, "the change is timestamped");

  const [lastMove] = await h.raw<{ from_status: string; to_status: string }>(
    `select from_status, to_status from public.nextvo_order_fulfilment_events
     where order_item_id = $1 and event_type = 'status_changed'
     order by created_at desc, seq desc limit 1`,
    [itemId],
  );
  assert.equal(lastMove.from_status, "waiting_to_order");
  assert.equal(lastMove.to_status, "ordered_from_supplier");
});

test("cancel, refund and delivered demand the server-side confirmation, not just a browser tick", async () => {
  await markPaid(ORDER);
  const productId = await seedPreorderProduct("fulfil-confirm-gate");
  const itemId = await seedItem(productId);
  await setStatus(itemId, "preorder_confirmed");
  await setStatus(itemId, "waiting_to_order");

  await assert.rejects(
    () => setStatus(itemId, "cancelled", false),
    /confirm/i,
    "a confirmation-flagged status must be refused when the caller did not confirm",
  );
  const allowed = await h.raw<{ to_status: string }>(
    `select to_status from public.nextvo_preorder_status_transitions where from_status = 'waiting_to_order'`,
  );
  assert.ok(
    allowed.some((row) => row.to_status === "cancelled"),
    "cancellation is still a legal move once confirmed",
  );

  const cancelled = await setStatus<{ result: { to_status: string } }>(
    itemId,
    "cancelled",
    true,
    "customer asked to stop",
  );
  assert.equal(cancelled[0].result.to_status, "cancelled");

  const refunded = await setStatus<{ result: { to_status: string } }>(itemId, "refunded", true, "wallet refund done");
  assert.equal(refunded[0].result.to_status, "refunded");
  const row = await fulfilmentOf(itemId);
  assert.equal(row.status, "refunded");
});

test("delivered is terminal and an in-stock line can never wear a pre-order status", async () => {
  await markPaid(ORDER);
  const productId = await seedPreorderProduct("fulfil-terminal");
  const itemId = await seedItem(productId);
  await setStatus(itemId, "preorder_confirmed");
  await setStatus(itemId, "waiting_to_order");
  await setStatus(itemId, "ordered_from_supplier");
  await setStatus(itemId, "awaiting_supplier_dispatch");
  await setStatus(itemId, "in_transit_from_china");
  await setStatus(itemId, "arrived_in_nigeria");
  await setStatus(itemId, "with_speedaf");
  await setStatus(itemId, "out_for_delivery");
  await setStatus(itemId, "delivered", true);
  await assert.rejects(() => setStatus(itemId, "waiting_to_order"), /cannot move from|terminal/i);

  // An in-stock product has no fulfilment row at all — and the function refuses to
  // invent one.
  const [inStock] = await h.raw<{ id: string }>(
    `insert into public.products (slug, name, price_ngn, stock_quantity, active) values ('fulfil-instock','In Stock', 5000, 3, true) returning id`,
  );
  const plainItem = await seedItem(inStock.id, ORDER_B);
  await assert.rejects(
    () => setStatus(plainItem, "waiting_to_order"),
    /fulfilment record|not a pre-order|pre-order/i,
    "the function must refuse rather than fabricate a fulfilment row",
  );
  const missing = await h.raw(`select * from public.nextvo_order_item_fulfilment where order_item_id = $1`, [
    plainItem,
  ]);
  assert.equal(missing.length, 0, "no row was created behind the scenes");
});

// -------------------------------------------------------------------------------------
// save_tracking
// -------------------------------------------------------------------------------------

test("tracking saves are admin-only", async () => {
  const productId = await seedPreorderProduct("fulfil-track-gate");
  const itemId = await seedItem(productId);
  const payload = JSON.stringify({ supplier_tracking_number: "SF123" });

  await assert.rejects(
    () => asAnon("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [itemId, payload]),
    /permission denied|42501/,
  );
  await assert.rejects(
    () => asCustomer("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [itemId, payload]),
    /permission denied|42501|administrator access required/i,
  );
});

test("malformed tracking data is refused before it can be stored", async () => {
  const productId = await seedPreorderProduct("fulfil-track-bad");
  const itemId = await seedItem(productId);

  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [
        itemId,
        JSON.stringify({ supplier_tracking_url: "javascript:alert(1)" }),
      ]),
    /start with http/i,
  );
  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [
        itemId,
        JSON.stringify({ supplier_tracking_url: "ftp://files.example/x" }),
      ]),
    /start with http/i,
  );
  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [
        itemId,
        JSON.stringify({ estimated_delivery_date: "soon" }),
      ]),
    /written as YYYY-MM-DD/,
    "a malformed date must produce a clear message, never a cast error",
  );
  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [
        itemId,
        JSON.stringify({ actual_delivery_date: "2999-01-01" }),
      ]),
    /in the future/i,
  );
  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [
        itemId,
        JSON.stringify({ speedaf_tracking_number: 42 }),
      ]),
    /must be text/,
  );

  const row = await fulfilmentOf(itemId);
  assert.equal(row.supplier_tracking_number, null, "nothing malformed was stored");
  const events = await h.raw(
    `select * from public.nextvo_order_fulfilment_events where order_item_id = $1 and event_type = 'tracking_updated'`,
    [itemId],
  );
  assert.equal(events.length, 0, "a refused save writes no history");
});

test("a valid tracking save stores the values, stamps the verification time and records only what changed", async () => {
  const productId = await seedPreorderProduct("fulfil-track-ok");
  const itemId = await seedItem(productId);

  const first = await asAdmin<{ result: Record<string, unknown> }>(
    "select public.nextvo_admin_save_tracking($1, $2::jsonb) as result",
    [
      itemId,
      JSON.stringify({
        supplier_tracking_number: "SF99887766",
        supplier_tracking_url: "https://track.example.com/sf/99887766",
        estimated_delivery_date: "2026-12-24",
      }),
    ],
  );
  assert.equal(first[0].result.changed, true);
  const row = await fulfilmentOf(itemId);
  assert.equal(row.supplier_tracking_number, "SF99887766");
  assert.equal(row.supplier_tracking_url, "https://track.example.com/sf/99887766");
  assert.equal(new Date(String(row.estimated_delivery_date)).toISOString().slice(0, 10), "2026-12-24");
  assert.ok(row.last_verified_tracking_update, "a stored number stamps the verification time");

  const [event] = await h.raw<{ detail: Record<string, unknown>; actor_id: string | null }>(
    `select detail, actor_id from public.nextvo_order_fulfilment_events
     where order_item_id = $1 and event_type = 'tracking_updated' order by created_at desc, seq desc limit 1`,
    [itemId],
  );
  assert.deepEqual(
    Object.keys(event.detail.fields as Record<string, unknown>).sort(),
    ["estimated_delivery_date", "supplier_tracking_number", "supplier_tracking_url"],
    "the event names exactly the fields that changed — nothing else",
  );
  assert.equal(event.actor_id, ADMIN);

  // Saving the same values again is a no-op: no second event, no rewritten history.
  const again = await asAdmin<{ result: Record<string, unknown> }>(
    "select public.nextvo_admin_save_tracking($1, $2::jsonb) as result",
    [itemId, JSON.stringify({ supplier_tracking_number: "SF99887766" })],
  );
  assert.equal(again[0].result.changed, false, "an identical save reports no change");
  const count = await h.raw<{ count: number }>(
    `select count(*)::int as count from public.nextvo_order_fulfilment_events where order_item_id = $1 and event_type = 'tracking_updated'`,
    [itemId],
  );
  assert.equal(count[0].count, 1, "no duplicate history for a no-op");
});

test("an in-stock item cannot receive pre-order tracking", async () => {
  const [inStock] = await h.raw<{ id: string }>(
    `insert into public.products (slug, name, price_ngn, stock_quantity, active) values ('fulfil-track-instock','Plain', 5000, 3, true) returning id`,
  );
  const plainItem = await seedItem(inStock.id, ORDER_B);
  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_admin_save_tracking($1, $2::jsonb) as result", [
        plainItem,
        JSON.stringify({ speedaf_tracking_number: "SA1" }),
      ]),
    /fulfilment record|not a pre-order|pre-order/i,
  );
});

// -------------------------------------------------------------------------------------
// Visibility of the underlying records
// -------------------------------------------------------------------------------------

test("the fulfilment history is admin-visible and append-only", async () => {
  await markPaid(ORDER);
  const productId = await seedPreorderProduct("fulfil-vis");
  const itemId = await seedItem(productId);
  await setStatus(itemId, "preorder_confirmed");
  await setStatus(itemId, "waiting_to_order");

  const asAdminEvents = await asAdmin<{ id: string }>(
    `select id from public.nextvo_order_fulfilment_events where order_item_id = $1`,
    [itemId],
  );
  assert.ok(asAdminEvents.length >= 2, "an admin sees the history");

  const asCustomerEvents = await asCustomer<{ id: string }>(
    `select id from public.nextvo_order_fulfilment_events where order_item_id = $1`,
    [itemId],
  );
  assert.equal(asCustomerEvents.length, 0, "a customer session sees nothing");

  await assert.rejects(
    () => asAnon(`select id from public.nextvo_order_fulfilment_events where order_item_id = $1`, [itemId]),
    /permission denied|42501/,
    "anon has no grant on the history at all",
  );

  await assert.rejects(
    () => asAdmin(`delete from public.nextvo_order_fulfilment_events where order_item_id = $1`, [itemId]),
    /append-only|cannot|permission denied/i,
    "history is never deleted",
  );
});

test("supplier cost and profit on a placed order stay behind the admin gate", async () => {
  await markPaid(ORDER);
  const productId = await seedPreorderProduct("fulfil-cost");
  const itemId = await seedItem(productId);
  await setStatus(itemId, "preorder_confirmed");

  const adminRow = await asAdmin<{ supplier_cost_ngn: number; estimated_profit_ngn: number }>(
    `select supplier_cost_ngn, estimated_profit_ngn from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [itemId],
  );
  assert.equal(adminRow.length, 1, "an admin reads the snapshots");
  assert.equal(Number(adminRow[0].supplier_cost_ngn), 0, "capture defaulted the unconfigured cost honestly");

  const customerRow = await asCustomer<Record<string, unknown>>(
    `select supplier_cost_ngn from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [itemId],
  );
  assert.equal(customerRow.length, 0, "a customer session cannot read cost snapshots");
  await assert.rejects(
    () =>
      asAnon(`select estimated_profit_ngn from public.nextvo_order_item_fulfilment where order_item_id = $1`, [itemId]),
    /permission denied|42501/,
    "anon has no grant on the fulfilment table at all",
  );
});
