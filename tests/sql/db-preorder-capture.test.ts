import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * Pre-order capture and configuration (20261217110000_nextvo_preorder_capture.sql).
 *
 * The parts of Part 2 that live in the database, proved against a real Postgres:
 *
 *   * the fulfilment snapshot is taken at purchase by a trigger, for pre-order products
 *     only, and never for an in-stock one;
 *   * an unknown cost stays unknown instead of becoming a profit claim;
 *   * a pre-order becomes `preorder_confirmed` only from the signed payment ledger, and
 *     only once — a client-informed payment_status confirms nothing;
 *   * the product configuration writer is admin-only, validates its inputs, and cannot
 *     be handed a profit figure to store;
 *   * the counts view excludes unpaid, cancelled and refunded rows.
 */

let h: Harness;

const ADMIN = "f0000000-0000-4000-8000-000000000001";
const CUSTOMER = "f0000000-0000-4000-8000-000000000003";

const asAdmin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asCustomer = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", CUSTOMER, sql, params, {});

let seq = 0;
function orderId(): string {
  seq += 1;
  return `f1000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
}

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'capture-admin@nextvo.test'), ($2,'capture-shopper@nextvo.test')`,
    [ADMIN, CUSTOMER],
  );
});

after(async () => {
  await h?.close();
});

/** Creates a product of the given mode with supplier costs of 8500 + 3238 unless told otherwise. */
async function seedProduct(
  mode: "in_stock" | "pre_order",
  opts: { withCosts?: boolean; price?: number } = {},
): Promise<string> {
  const price = opts.price ?? 21999;
  const [row] = await h.raw<{ id: string }>(
    `insert into public.products (slug, name, price_ngn, fulfilment_type, preorder_enabled)
     values ($1, $2, $3, $4, $5) returning id`,
    [`cap-${mode}-${Math.random().toString(36).slice(2, 10)}`, `${mode} item`, price, mode, mode === "pre_order"],
  );
  if (opts.withCosts !== false) {
    await h.raw(
      `insert into public.nextvo_admin_product_details (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn)
       values ($1, 8500, 3238)`,
      [row.id],
    );
  }
  return row.id;
}

async function seedOrder(): Promise<string> {
  const id = orderId();
  await h.raw(
    `insert into public.orders (id, tracking_code, customer_name, payment_status) values ($1, $2, 'Buyer', 'pending')`,
    [id, `NVCAP${seq}`],
  );
  return id;
}

async function addItem(order: string, product: string, unitPrice = 21999, quantity = 1): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.order_items (order_id, product_id, product_name, unit_price_ngn, quantity, line_total_ngn)
     values ($1, $2, 'Widget', $3::numeric, $4::integer, ($3::numeric * $4::integer)) returning id`,
    [order, product, unitPrice, quantity],
  );
  return row.id;
}

async function fulfilmentOf(itemId: string) {
  const rows = await h.raw<{
    fulfilment_type: string;
    supplier_cost_ngn: number | null;
    selling_price_ngn: number;
    estimated_profit_ngn: number | null;
    preorder_delivery_min_days: number;
    preorder_delivery_max_days: number;
    status: string | null;
  }>(`select * from public.nextvo_order_item_fulfilment where order_item_id = $1`, [itemId]);
  return rows[0] ?? null;
}

// -------------------------------------------------------------------------------------
// Capture at purchase
// -------------------------------------------------------------------------------------

test("a pre-order item is snapshotted at purchase, with the product's window and costs", async () => {
  const product = await seedProduct("pre_order");
  const order = await seedOrder();
  const item = await addItem(order, product);

  const row = await fulfilmentOf(item);
  assert.ok(row, "the capture trigger wrote a fulfilment row");
  assert.equal(row.fulfilment_type, "pre_order");
  assert.equal(row.status, null, "payment has not been verified yet, so nothing is confirmed");
  assert.equal(Number(row.selling_price_ngn), 21999, "the price the customer actually paid");
  assert.equal(Number(row.supplier_cost_ngn), 11738, "8500 + 3238, captured at purchase");
  assert.equal(Number(row.estimated_profit_ngn), 10261, "21999 - 11738");
  assert.equal(row.preorder_delivery_min_days, 14);
  assert.equal(row.preorder_delivery_max_days, 25);
});

test("an in-stock order is left completely alone", async () => {
  const product = await seedProduct("in_stock");
  const order = await seedOrder();
  const item = await addItem(order, product);

  assert.equal(await fulfilmentOf(item), null, "no fulfilment row exists for an in-stock item");
  const events = await h.raw<{ id: string }>(
    `select id from public.nextvo_order_fulfilment_events where order_id = $1`,
    [order],
  );
  assert.equal(events.length, 0, "and no history was written for it either");
});

test("an unknown cost stays unknown — it never becomes a claim that the price is all profit", async () => {
  const product = await seedProduct("pre_order", { withCosts: false });
  const order = await seedOrder();
  const item = await addItem(order, product);

  const row = await fulfilmentOf(item);
  assert.ok(row);
  assert.equal(row.supplier_cost_ngn, null, "no cost was recorded, so none is invented");
  assert.equal(row.estimated_profit_ngn, null, "profit is unknown, not the full selling price");
  assert.equal(Number(row.selling_price_ngn), 21999, "the selling price is still captured");
});

test("later product edits cannot reach back into a captured order", async () => {
  const product = await seedProduct("pre_order");
  const order = await seedOrder();
  const item = await addItem(order, product);

  await h.raw(`update public.products set price_ngn = 99999, fulfilment_type = 'in_stock' where id = $1`, [product]);
  await h.raw(
    `update public.nextvo_admin_product_details set preorder_supplier_cost_ngn = 1, preorder_supplier_shipping_cost_ngn = 1 where product_id = $1`,
    [product],
  );

  const row = await fulfilmentOf(item);
  assert.ok(row);
  assert.equal(Number(row.selling_price_ngn), 21999, "the captured price is unchanged");
  assert.equal(Number(row.supplier_cost_ngn), 11738, "the captured cost is unchanged");
  assert.equal(Number(row.estimated_profit_ngn), 10261, "the captured profit is unchanged");
  assert.equal(row.fulfilment_type, "pre_order", "and so is the fulfilment mode");
});

test("two items on one order each keep their own snapshot", async () => {
  const productA = await seedProduct("pre_order", { price: 21999 });
  const productB = await seedProduct("pre_order", { price: 5000, withCosts: false });
  const order = await seedOrder();
  const itemA = await addItem(order, productA);
  const itemB = await addItem(order, productB, 5000);

  const a = await fulfilmentOf(itemA);
  const b = await fulfilmentOf(itemB);
  assert.ok(a && b);
  assert.equal(Number(a.selling_price_ngn), 21999);
  assert.equal(Number(b.selling_price_ngn), 5000, "each item keeps its own selling price");
  assert.equal(Number(a.estimated_profit_ngn), 10261);
  assert.equal(b.estimated_profit_ngn, null, "and its own honest unknown-cost state");
});

// -------------------------------------------------------------------------------------
// Confirmation comes only from the payment ledger
// -------------------------------------------------------------------------------------

test("a verified payment confirms the pre-order and records who and when", async () => {
  const product = await seedProduct("pre_order");
  const order = await seedOrder();
  const item = await addItem(order, product);

  assert.equal((await fulfilmentOf(item))?.status, null, "still unconfirmed before payment");

  await h.raw(
    `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
     values ('paystack', 'capref-1', $1, 21999, 'verified', now())`,
    [order],
  );

  const row = await fulfilmentOf(item);
  assert.equal(row?.status, "preorder_confirmed", "the ledger confirmation moved the status");

  const events = await h.raw<{
    event_type: string;
    to_status: string;
    actor_kind: string;
    detail: Record<string, unknown>;
  }>(
    `select event_type, to_status, actor_kind, detail from public.nextvo_order_fulfilment_events
     where order_id = $1 and order_item_id = $2`,
    [order, item],
  );
  assert.equal(events.length, 1, "exactly one payment_confirmed event");
  assert.equal(events[0].event_type, "payment_confirmed");
  assert.equal(events[0].to_status, "preorder_confirmed");
  assert.equal(events[0].actor_kind, "system", "the system recorded it, not a person");
  assert.equal(events[0].detail.provider, "paystack");
});

test("a second verified payment for the same order confirms nothing twice", async () => {
  const product = await seedProduct("pre_order");
  const order = await seedOrder();
  await addItem(order, product);

  await h.raw(
    `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
     values ('paystack', 'capref-2a', $1, 10000, 'verified', now())`,
    [order],
  );
  await h.raw(
    `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
     values ('flutterwave', 'capref-2b', $1, 11999, 'verified', now())`,
    [order],
  );

  const events = await h.raw<{ id: string }>(
    `select id from public.nextvo_order_fulfilment_events where order_id = $1 and event_type = 'payment_confirmed'`,
    [order],
  );
  assert.equal(events.length, 1, "idempotent: only rows still waiting are confirmed");
});

test("a client-informed payment_status confirms nothing", async () => {
  const product = await seedProduct("pre_order");
  const order = await seedOrder();
  const item = await addItem(order, product);

  // The exact attack the webhook exists to prevent: a customer claiming "paid".
  await h.raw(`update public.orders set payment_status = 'paid', paid_at = now() where id = $1`, [order]);

  assert.equal((await fulfilmentOf(item))?.status, null, "orders.payment_status is not evidence of payment");
  const events = await h.raw<{ id: string }>(
    `select id from public.nextvo_order_fulfilment_events where order_id = $1`,
    [order],
  );
  assert.equal(events.length, 0, "and no confirmation event was written");
});

test("a pending payment does not confirm anything", async () => {
  const product = await seedProduct("pre_order");
  const order = await seedOrder();
  const item = await addItem(order, product);

  await h.raw(
    `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status)
     values ('paystack', 'capref-pending', $1, 21999, 'pending')`,
    [order],
  );

  assert.equal((await fulfilmentOf(item))?.status, null, "only status = 'verified' counts");
});

// -------------------------------------------------------------------------------------
// The configuration writer
// -------------------------------------------------------------------------------------

test("an admin can switch a product into pre-order mode and the numbers are validated", async () => {
  const product = await seedProduct("in_stock", { withCosts: false });

  const [saved] = await asAdmin<{ result: Record<string, unknown> }>(
    `select public.nextvo_admin_save_product_preorder($1, $2) as result`,
    [
      product,
      JSON.stringify({
        fulfilment_type: "pre_order",
        preorder_enabled: true,
        preorder_delivery_min_days: 10,
        preorder_delivery_max_days: 20,
      }),
    ],
  );
  assert.equal(saved.result.fulfilment_type, "pre_order");
  assert.equal(saved.result.preorder_delivery_min_days, 10);
  assert.equal(saved.result.preorder_delivery_max_days, 20);

  const [row] = await h.raw<{
    fulfilment_type: string;
    preorder_enabled: boolean;
    is_preorder: boolean;
    preorder_delivery_max_days: number;
  }>(
    `select fulfilment_type, preorder_enabled, is_preorder, preorder_delivery_max_days from public.products where id = $1`,
    [product],
  );
  assert.equal(row.fulfilment_type, "pre_order", "the mode was written");
  assert.equal(row.preorder_enabled, true);
  assert.equal(row.is_preorder, true, "the generated flag follows");
  assert.equal(row.preorder_delivery_max_days, 20);

  const [costs] = await h.raw<{ preorder_total_supplier_cost_ngn: number }>(
    `select preorder_total_supplier_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [product],
  );
  assert.equal(Number(costs.preorder_total_supplier_cost_ngn), 0, "an empty cost is stored as zero, not as a guess");
});

test("the configuration writer refuses a bad window, a negative cost and an oversized message", async () => {
  const product = await seedProduct("pre_order");

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({
          fulfilment_type: "pre_order",
          preorder_delivery_min_days: 30,
          preorder_delivery_max_days: 20,
        }),
      ]),
    /maximum delivery days must be greater than or equal to the minimum/,
    "min > max is refused in words, not by a constraint name",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_supplier_cost_ngn: -5 }),
      ]),
    /cannot be negative/,
    "a negative supplier cost is refused",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_delivery_min_days: -1 }),
      ]),
    /at least 1/,
    "a negative delivery window is refused",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_delivery_min_days: 0 }),
      ]),
    /at least 1/,
    "a zero minimum is refused for an active pre-order",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_delivery_min_days: 1.5 }),
      ]),
    /invalid input syntax|integer/,
    "a fractional minimum is refused rather than rounded",
  );

  for (const minDays of [null, ""]) {
    await assert.rejects(
      () =>
        asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
          product,
          JSON.stringify({ fulfilment_type: "pre_order", preorder_delivery_min_days: minDays }),
        ]),
      /at least 1/,
      "an explicit null or blank active minimum is not treated as an omitted key",
    );
  }

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_enabled: "yes" }),
      ]),
    /accepting switch must be true or false/,
    "a malformed accepting value is rejected instead of coerced",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_supplier_cost_ngn: 1.234 }),
      ]),
    /at most two decimal places/,
    "numeric(12,2) cannot silently round a supplied cost",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_supplier_cost_ngn: "1.2300000000000001" }),
      ]),
    /at most two decimal places/,
    "a long decimal is rejected before numeric(12,2) can round it",
  );

  for (const cost of ["NaN", "Infinity", "-Infinity"]) {
    await assert.rejects(
      () =>
        asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
          product,
          JSON.stringify({ fulfilment_type: "pre_order", preorder_supplier_cost_ngn: cost }),
        ]),
      /finite NGN amount/,
      "a non-finite cost is refused",
    );
  }

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "pre_order", preorder_message: "x".repeat(1001) }),
      ]),
    /1000 characters or fewer/,
    "an oversized message is refused",
  );

  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "dropship" }),
      ]),
    /in_stock or pre_order/,
    "an unknown fulfilment mode is refused",
  );
});

test("a non-admin cannot configure pre-order at all", async () => {
  const product = await seedProduct("pre_order");

  await assert.rejects(
    () =>
      asCustomer(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
        product,
        JSON.stringify({ fulfilment_type: "in_stock" }),
      ]),
    /Administrator access required/,
    "the writer checks the session, not the caller's claim",
  );

  await assert.rejects(
    () => asCustomer(`select public.nextvo_admin_save_product_preorder($1, $2)`, [product, JSON.stringify({})]),
    /permission denied|Administrator access required/,
    "and anon cannot even reach the function",
  );

  const [row] = await h.raw<{ fulfilment_type: string }>(`select fulfilment_type from public.products where id = $1`, [
    product,
  ]);
  assert.equal(row.fulfilment_type, "pre_order", "the rejected calls changed nothing");
});

test("a profit figure passed in by the browser is ignored — profit is never an input", async () => {
  const product = await seedProduct("in_stock", { withCosts: false, price: 21999 });

  await asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
    product,
    JSON.stringify({
      fulfilment_type: "pre_order",
      preorder_supplier_cost_ngn: 8500,
      preorder_supplier_shipping_cost_ngn: 3238,
      estimated_profit_ngn: 999999,
      total_supplier_cost_ngn: 1,
      selling_price_ngn: 1,
    }),
  ]);

  const [economics] = await h.raw<{
    total_supplier_cost_ngn: number;
    estimated_profit_ngn: number;
    selling_price_ngn: number;
  }>(
    `select total_supplier_cost_ngn, estimated_profit_ngn, selling_price_ngn
     from public.nextvo_admin_product_economics where product_id = $1`,
    [product],
  );
  assert.equal(
    Number(economics.total_supplier_cost_ngn),
    11738,
    "the total is generated from the inputs, not from the payload",
  );
  assert.equal(Number(economics.selling_price_ngn), 21999, "the selling price was not overwritten by the payload");
  assert.equal(Number(economics.estimated_profit_ngn), 10261, "and profit is still price minus total");
});

test("a caller that flips one switch cannot reset the fields it did not mention", async () => {
  const product = await seedProduct("in_stock", { withCosts: false, price: 21999 });

  // Configure it fully first.
  await asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
    product,
    JSON.stringify({
      fulfilment_type: "pre_order",
      preorder_enabled: true,
      preorder_delivery_min_days: 7,
      preorder_delivery_max_days: 21,
      preorder_message: "Ships from overseas.",
      preorder_supplier_cost_ngn: 8500,
      preorder_supplier_shipping_cost_ngn: 3238,
    }),
  ]);

  // Now flip ONLY the accepting switch, exactly as the management list does.
  await asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
    product,
    JSON.stringify({ preorder_enabled: false }),
  ]);

  const [row] = await h.raw<{
    fulfilment_type: string;
    preorder_enabled: boolean;
    preorder_delivery_min_days: number;
    preorder_delivery_max_days: number;
    preorder_message: string;
  }>(
    `select fulfilment_type, preorder_enabled, preorder_delivery_min_days, preorder_delivery_max_days, preorder_message
     from public.products where id = $1`,
    [product],
  );
  assert.equal(row.preorder_enabled, false, "the switch itself moved");
  assert.equal(row.fulfilment_type, "pre_order", "the mode was untouched");
  assert.equal(row.preorder_delivery_min_days, 7, "the window was untouched");
  assert.equal(row.preorder_delivery_max_days, 21);
  assert.equal(row.preorder_message, "Ships from overseas.", "the message was untouched");

  const [costs] = await h.raw<{ total: number }>(
    `select preorder_total_supplier_cost_ngn as total from public.nextvo_admin_product_details where product_id = $1`,
    [product],
  );
  assert.equal(Number(costs.total), 11738, "and so were the supplier costs");
});

test("switching an in-stock row into pre-order starts paused instead of inheriting stale activation", async () => {
  const product = await seedProduct("in_stock", { withCosts: false });
  await h.raw(
    `update public.products set preorder_enabled = true, preorder_delivery_min_days = 7,
       preorder_delivery_max_days = 21, preorder_message = 'Saved overseas copy' where id = $1`,
    [product],
  );
  // The accepting guard forces the stale in-stock flag off on this write.
  const [before] = await h.raw<{ preorder_enabled: boolean }>(
    `select preorder_enabled from public.products where id = $1`,
    [product],
  );
  assert.equal(before.preorder_enabled, false);

  await asAdmin(`select public.nextvo_admin_save_product_preorder($1, $2)`, [
    product,
    JSON.stringify({ fulfilment_type: "pre_order" }),
  ]);
  const [after] = await h.raw<{
    fulfilment_type: string;
    preorder_enabled: boolean;
    preorder_delivery_min_days: number;
    preorder_delivery_max_days: number;
    preorder_message: string;
  }>(
    `select fulfilment_type, preorder_enabled, preorder_delivery_min_days, preorder_delivery_max_days, preorder_message
     from public.products where id = $1`,
    [product],
  );
  assert.equal(after.fulfilment_type, "pre_order");
  assert.equal(after.preorder_enabled, false, "mode alone does not activate a stale switch");
  assert.equal(after.preorder_delivery_min_days, 7, "the saved window is preserved");
  assert.equal(after.preorder_delivery_max_days, 21);
  assert.equal(after.preorder_message, "Saved overseas copy");
});

// -------------------------------------------------------------------------------------
// Counts
// -------------------------------------------------------------------------------------

test("the counts view counts only paid, unstopped pre-orders", async () => {
  const product = await seedProduct("pre_order");
  const thresholdOrder = async (label: string) => {
    const order = await seedOrder();
    const item = await addItem(order, product);
    return { order, item, label };
  };

  const unpaid = await thresholdOrder("unpaid");
  const cancelled = await thresholdOrder("cancelled");
  const refunded = await thresholdOrder("refunded");
  const paidOne = await thresholdOrder("paid-1");
  const paidTwo = await thresholdOrder("paid-2");
  const paidThree = await thresholdOrder("paid-3");

  // Three genuinely paid pre-orders.
  for (const entry of [paidOne, paidTwo, paidThree]) {
    await h.raw(
      `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
       values ('paystack', 'thr-' || $2, $1, 21999, 'verified', now())`,
      [entry.order, entry.label],
    );
  }
  // One confirmed and then stopped.
  await h.raw(
    `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
     values ('paystack', 'thr-cancel', $1, 21999, 'verified', now())`,
    [cancelled.order],
  );
  await h.raw(`update public.nextvo_order_item_fulfilment set status = 'cancelled' where order_item_id = $1`, [
    cancelled.item,
  ]);
  await h.raw(
    `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
     values ('paystack', 'thr-refund', $1, 21999, 'verified', now())`,
    [refunded.order],
  );
  await h.raw(`update public.nextvo_order_item_fulfilment set status = 'refunded' where order_item_id = $1`, [
    refunded.item,
  ]);

  // The unpaid order really is captured and still waiting — proof that "awaiting
  // payment" is a real state rather than a row that never got created.
  const [unpaidRow] = await h.raw<{ status: string | null }>(
    `select status from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [unpaid.item],
  );
  assert.equal(unpaidRow.status, null, "the unpaid pre-order is captured but unconfirmed");

  const [counts] = await h.raw<{
    confirmed_paid_preorders: number;
    awaiting_payment: number;
    stopped: number;
    total_captured: number;
  }>(`select * from public.nextvo_preorder_product_counts where product_id = $1`, [product]);

  assert.equal(counts.confirmed_paid_preorders, 3, "three paid, unstopped pre-orders — not five, not two");
  assert.equal(counts.awaiting_payment, 1, "the unpaid one is visible as unpaid, never as confirmed");
  assert.equal(counts.stopped, 2, "cancelled and refunded are counted separately and excluded from success");
  assert.equal(counts.total_captured, 6, "every captured item is accounted for");

  // The threshold helper the Admin and Zenitsu read: nothing is confirmed for an
  // in-stock product, so the view has no row for it at all.
  const inStock = await seedProduct("in_stock");
  const missing = await h.raw(`select * from public.nextvo_preorder_product_counts where product_id = $1`, [inStock]);
  assert.equal(missing.length, 0, "an in-stock product has no pre-order counts to report");
});

test("the pre-order threshold setting is seeded once and is admin-managed", async () => {
  const [row] = await h.raw<{ value: Record<string, unknown> }>(
    `select value from public.nextvo_store_settings where key = 'preorder'`,
  );
  assert.ok(row, "the settings row exists");
  assert.equal(row.value.sales_threshold, 5, "the brief's example default of five");

  await asAdmin(
    `update public.nextvo_store_settings set value = '{"sales_threshold": 8}'::jsonb where key = 'preorder'`,
  );
  const [after] = await h.raw<{ value: Record<string, unknown> }>(
    `select value from public.nextvo_store_settings where key = 'preorder'`,
  );
  assert.equal(after.value.sales_threshold, 8, "an admin can change it");

  // RLS answers this silently rather than with an error: the row simply does not match
  // the policy, so the statement updates nothing. Asserting the value survived is the
  // honest check — expecting a rejection would be testing for the wrong failure.
  const attempted = await asCustomer<{ count: number }>(
    `update public.nextvo_store_settings set value = '{"sales_threshold": 1}'::jsonb where key = 'preorder' returning 1 as count`,
  );
  assert.equal(attempted.length, 0, "a non-admin's update matched no row");
  const [still] = await h.raw<{ value: Record<string, unknown> }>(
    `select value from public.nextvo_store_settings where key = 'preorder'`,
  );
  assert.equal(still.value.sales_threshold, 8, "so the threshold did not move");

  // Re-seeding must not reset an owner's choice.
  await h.raw(
    `insert into public.nextvo_store_settings (key, value) values ('preorder', '{"sales_threshold": 5}'::jsonb) on conflict (key) do nothing`,
  );
  const [final] = await h.raw<{ value: Record<string, unknown> }>(
    `select value from public.nextvo_store_settings where key = 'preorder'`,
  );
  assert.equal(final.value.sales_threshold, 8, "the migration's seed never overwrites a tuned value");
});
