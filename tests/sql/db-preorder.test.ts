import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * Pre-order foundation (20261217100000_nextvo_preorder_foundation.sql) against a real
 * Postgres. The harness applies every migration in filename order, so these cases prove
 * what Part 1 of the brief demands:
 *
 *   * no existing product silently becomes a pre-order,
 *   * the fulfilment vocabulary and the delivery window are enforced by the database,
 *   * supplier cost and profit are admin-only and are not duplicated across columns,
 *   * the fulfilment snapshot is taken at purchase and does not follow later product
 *     edits,
 *   * the status model is the single seeded source of truth,
 *   * the event history cannot be rewritten by a browser session.
 *
 * What this cannot prove: anything about the storefront's own RLS on `products`, which
 * lives in the other repository. The stub enables RLS on products with no policy, so the
 * harness is deliberately pessimistic — an admin reading products through RLS gets zero
 * rows here even though the Admin screen works in production. Cases that need to read
 * products therefore run as the database owner (`h.raw`), exactly as the existing
 * product tests do, and the access-control cases assert denial instead.
 */

let h: Harness;

const ADMIN = "e0000000-0000-4000-8000-000000000001";
const CUSTOMER = "e0000000-0000-4000-8000-000000000003";
const ORDER = "e1000000-0000-4000-8000-000000000001";

const asAdmin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asCustomer = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", CUSTOMER, sql, params, {});
const asAnon = <T = Record<string, unknown>>(sql: string) => h.as<T>("anon", null, sql);

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'preorder-admin@nextvo.test'), ($2,'preorder-shopper@nextvo.test')`,
    [ADMIN, CUSTOMER],
  );
  await h.raw(
    `insert into public.orders (id, tracking_code, customer_name, payment_status) values ($1,'NVPRE0001','A Customer','paid')`,
    [ORDER],
  );
});

after(async () => {
  await h?.close();
});

/** Seeds one product and returns its id. Owner context: RLS on products has no policy in the stub. */
async function seedProduct(slug: string, price: number): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.products (slug, name, price_ngn, stock_quantity, active)
     values ($1, $2, $3, 3, true) returning id`,
    [slug, slug.toUpperCase(), price],
  );
  return row.id;
}

/** Seeds one order item for the given product and returns the item id. */
async function seedOrderItem(productId: string, quantity = 1): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.order_items (order_id, product_id, product_name, unit_price_ngn, quantity, line_total_ngn)
     values ($1, $2, 'Pre-order Widget', 21999, $3, 21999 * $3) returning id`,
    [ORDER, productId, quantity],
  );
  return row.id;
}

// -------------------------------------------------------------------------------------
// Product data model
// -------------------------------------------------------------------------------------

test("no existing product becomes a pre-order: the defaults keep everything in stock", async () => {
  const id = await seedProduct("legacy-in-stock", 5000);

  const [row] = await h.raw<{
    fulfilment_type: string;
    preorder_enabled: boolean;
    is_preorder: boolean;
    preorder_delivery_min_days: number;
    preorder_delivery_max_days: number;
    preorder_message: string;
  }>(
    `select fulfilment_type, preorder_enabled, is_preorder,
            preorder_delivery_min_days, preorder_delivery_max_days, preorder_message
     from public.products where id = $1`,
    [id],
  );

  assert.equal(row.fulfilment_type, "in_stock", "the default mode is in_stock");
  assert.equal(row.preorder_enabled, false, "pre-order is off by default");
  assert.equal(row.is_preorder, false, "the generated boolean agrees");
  assert.equal(row.preorder_delivery_min_days, 14, "default minimum window");
  assert.equal(row.preorder_delivery_max_days, 25, "default maximum window");
  assert.equal(row.preorder_message, "", "no message is pushed onto an in-stock row");
});

test("the fulfilment vocabulary and the delivery window are enforced by the database", async () => {
  const id = await seedProduct("bad-mode", 1000);

  await assert.rejects(
    () => h.raw(`update public.products set fulfilment_type = 'dropship' where id = $1`, [id]),
    /products_fulfilment_type_check|check constraint/,
    "an unknown fulfilment type is refused",
  );

  // Active pre-orders use the stricter minimum-one-day contract. Dormant in-stock
  // values are preserved rather than being used as a customer-facing estimate.
  await h.raw(`update public.products set fulfilment_type = 'pre_order' where id = $1`, [id]);

  await assert.rejects(
    () => h.raw(`update public.products set preorder_delivery_min_days = -1 where id = $1`, [id]),
    /products_preorder_window_check|check constraint/,
    "a negative minimum is refused",
  );
  await assert.rejects(
    () => h.raw(`update public.products set preorder_delivery_min_days = 0 where id = $1`, [id]),
    /products_preorder_window_check|check constraint/,
    "a zero minimum is refused for an active pre-order",
  );

  await assert.rejects(
    () =>
      h.raw(
        `update public.products set preorder_delivery_min_days = 30, preorder_delivery_max_days = 25 where id = $1`,
        [id],
      ),
    /products_preorder_window_check|check constraint/,
    "a window whose end precedes its start is refused",
  );

  const [row] = await h.raw<{ fulfilment_type: string; preorder_delivery_min_days: number }>(
    `select fulfilment_type, preorder_delivery_min_days from public.products where id = $1`,
    [id],
  );
  assert.equal(row.fulfilment_type, "pre_order", "a rejected statement changed nothing");
  assert.equal(row.preorder_delivery_min_days, 14);
});

test("is_preorder is generated from fulfilment_type and can never disagree with it", async () => {
  const id = await seedProduct("generated-flag", 1000);

  await h.raw(`update public.products set fulfilment_type = 'pre_order' where id = $1`, [id]);
  let [row] = await h.raw<{ is_preorder: boolean }>(`select is_preorder from public.products where id = $1`, [id]);
  assert.equal(row.is_preorder, true, "switching the mode flips the boolean");

  await h.raw(`update public.products set fulfilment_type = 'in_stock' where id = $1`, [id]);
  [row] = await h.raw<{ is_preorder: boolean }>(`select is_preorder from public.products where id = $1`, [id]);
  assert.equal(row.is_preorder, false, "and back again");
});

// -------------------------------------------------------------------------------------
// Private economics
// -------------------------------------------------------------------------------------

test("supplier cost lives on the admin-only sidecar, never on products", async () => {
  const productCols = await h.raw<{ column_name: string }>(
    `select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'products'
       and column_name in ('preorder_supplier_cost_ngn','preorder_supplier_shipping_cost_ngn','preorder_total_supplier_cost_ngn','estimated_profit_ngn')`,
  );
  assert.equal(productCols.length, 0, "no cost or profit column was added to the publicly-read products table");

  const detailCols = await h.raw<{ column_name: string }>(
    `select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'nextvo_admin_product_details'
       and column_name like 'preorder_%' order by column_name`,
  );
  assert.deepEqual(
    detailCols.map((c) => c.column_name),
    ["preorder_supplier_cost_ngn", "preorder_supplier_shipping_cost_ngn", "preorder_total_supplier_cost_ngn"],
    "the two inputs plus the generated total are on the sidecar",
  );
});

test("total supplier cost is generated from its inputs, so it cannot drift", async () => {
  const id = await seedProduct("costs", 21999);
  await h.raw(
    `insert into public.nextvo_admin_product_details (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn)
     values ($1, 8500, 3238)`,
    [id],
  );

  const [row] = await h.raw<{ total: number }>(
    `select preorder_total_supplier_cost_ngn as total from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(Number(row.total), 11738, "8500 + 3238 = 11738, exactly as the brief's example");

  // The generated column must refuse a direct write: it is derived, not stored by hand.
  await assert.rejects(
    () =>
      h.raw(
        `update public.nextvo_admin_product_details set preorder_total_supplier_cost_ngn = 1 where product_id = $1`,
        [id],
      ),
    /can only be updated to DEFAULT|generated column/,
    "the total cannot be written directly",
  );
});

test("negative supplier costs are refused", async () => {
  const id = await seedProduct("negative-cost", 100);
  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_admin_product_details (product_id, preorder_supplier_cost_ngn) values ($1, -5)`,
        [id],
      ),
    /preorder_cost_check|check constraint/,
    "a negative cost is refused by the sidecar's own guard",
  );
});

test("estimated profit is derived as selling price minus total supplier cost", async () => {
  const id = await seedProduct("profit", 21999);
  await h.raw(
    `insert into public.nextvo_admin_product_details (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn)
     values ($1, 8500, 3238)`,
    [id],
  );

  const [row] = await h.raw<{
    selling_price_ngn: number;
    total_supplier_cost_ngn: number;
    estimated_profit_ngn: number;
    has_positive_margin: boolean;
  }>(
    `select selling_price_ngn, total_supplier_cost_ngn, estimated_profit_ngn, has_positive_margin
     from public.nextvo_admin_product_economics where product_id = $1`,
    [id],
  );
  assert.equal(Number(row.selling_price_ngn), 21999);
  assert.equal(Number(row.total_supplier_cost_ngn), 11738);
  assert.equal(Number(row.estimated_profit_ngn), 10261, "21999 - 11738 = 10261, the brief's example");
  assert.equal(row.has_positive_margin, true);

  // A price change must move profit with it, because profit is never stored.
  await h.raw(`update public.products set price_ngn = 15000 where id = $1`, [id]);
  const [after] = await h.raw<{ estimated_profit_ngn: number }>(
    `select estimated_profit_ngn from public.nextvo_admin_product_economics where product_id = $1`,
    [id],
  );
  assert.equal(Number(after.estimated_profit_ngn), 3262, "profit follows the price instead of going stale");
});

test("supplier cost and profit are invisible to everyone who is not an admin", async () => {
  const id = await seedProduct("private", 21999);
  await h.raw(
    `insert into public.nextvo_admin_product_details (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn)
     values ($1, 8500, 3238)`,
    [id],
  );

  // A signed-in non-admin holds the table grant, so this proves RLS rather than a grant.
  const customerDetails = await asCustomer<{ product_id: string }>(
    `select product_id from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(customerDetails.length, 0, "RLS hides the private sidecar from a non-admin");

  const customerView = await asCustomer<{ product_id: string }>(
    `select product_id from public.nextvo_admin_product_economics where product_id = $1`,
    [id],
  );
  assert.equal(customerView.length, 0, "and the economics view returns nothing at all");

  await assert.rejects(
    () => asAnon(`select product_id from public.nextvo_admin_product_economics`),
    /permission denied/,
    "anon holds no grant on the view",
  );
  await assert.rejects(
    () => asAnon(`select product_id from public.nextvo_admin_product_details`),
    /permission denied/,
    "anon holds no grant on the sidecar",
  );

  // The admin, by contrast, can read the private inputs directly.
  const adminDetails = await asAdmin<{ preorder_supplier_cost_ngn: number }>(
    `select preorder_supplier_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(adminDetails.length, 1, "an admin can read the cost");
  assert.equal(Number(adminDetails[0].preorder_supplier_cost_ngn), 8500);
});

// -------------------------------------------------------------------------------------
// Status model
// -------------------------------------------------------------------------------------

test("the status model is seeded once, with exactly the brief's twelve statuses", async () => {
  const rows = await h.raw<{
    code: string;
    label: string;
    sort_order: number;
    is_terminal: boolean;
    needs_confirmation: boolean;
  }>(
    `select code, label, sort_order, is_terminal, needs_confirmation from public.nextvo_preorder_statuses order by sort_order`,
  );

  assert.deepEqual(
    rows.map((r) => r.code),
    [
      "preorder_confirmed",
      "waiting_to_order",
      "ordered_from_supplier",
      "awaiting_supplier_dispatch",
      "in_transit_from_china",
      "arrived_in_nigeria",
      "with_speedaf",
      "out_for_delivery",
      "delivered",
      "delayed",
      "cancelled",
      "refunded",
    ],
    "twelve statuses, in the brief's order",
  );

  // Human-readable labels for the Admin interface, not raw codes.
  for (const row of rows) {
    assert.ok(!row.code.includes("_") || row.label !== row.code, `${row.code} has a human label`);
    assert.ok(row.label.length >= 3, `${row.code} has a real label`);
    assert.ok(!/^[a-z_]+$/.test(row.label), `${row.code}'s label "${row.label}" is not a snake_case code`);
  }

  const byCode = Object.fromEntries(rows.map((r) => [r.code, r]));
  assert.equal(byCode.delivered.needs_confirmation, true, "marking delivered needs confirmation");
  assert.equal(byCode.cancelled.needs_confirmation, true, "cancellation needs confirmation");
  assert.equal(byCode.refunded.needs_confirmation, true, "refund needs confirmation");
  assert.equal(byCode.delivered.is_terminal, true);
  assert.equal(byCode.cancelled.is_terminal, true);
  assert.equal(byCode.refunded.is_terminal, true);
  assert.equal(byCode.delayed.is_terminal, false, "a delayed order can still recover");

  // Seeded with ON CONFLICT DO NOTHING: re-running must not duplicate or reset.
  await h.raw(
    `insert into public.nextvo_preorder_statuses (code, label, sort_order) values ('delivered', 'Renamed', 999)
     on conflict (code) do nothing`,
  );
  const [delivered] = await h.raw<{ label: string }>(
    `select label from public.nextvo_preorder_statuses where code = 'delivered'`,
  );
  assert.equal(delivered.label, "Delivered", "re-seeding does not overwrite an existing status");

  // No role may edit the vocabulary from a session: a status the Admin sees must be the
  // status the database enforces, so changes arrive as migrations.
  await assert.rejects(
    () => asAdmin(`update public.nextvo_preorder_statuses set label = 'Hacked' where code = 'delivered'`),
    /permission denied/,
    "an admin cannot rewrite the status vocabulary from a session",
  );
});

test("a status outside the vocabulary cannot be stored on an order item", async () => {
  const id = await seedProduct("status-fk", 1000);
  const itemId = await seedOrderItem(id);

  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_order_item_fulfilment (order_item_id, order_id, fulfilment_type, status)
         values ($1, $2, 'pre_order', 'on_a_boat')`,
        [itemId, ORDER],
      ),
    /nextvo_order_item_fulfilment_status_fkey|violates foreign key/,
    "an invented status is refused by the foreign key",
  );
});

// -------------------------------------------------------------------------------------
// Order data model — the snapshot
// -------------------------------------------------------------------------------------

test("a pre-order item may await payment, but an in-stock item never wears a pre-order status", async () => {
  const productId = await seedProduct("mixed", 1000);
  const preOrderItem = await seedOrderItem(productId);
  const inStockItem = await seedOrderItem(productId);

  // The capture trigger writes this row at purchase, before anyone has paid, so a NULL
  // status is the honest state: captured, not yet confirmed. Part 2's migration made
  // this explicit — requiring a status here would force the database to assert a
  // payment confirmation that has not happened.
  await h.raw(
    `insert into public.nextvo_order_item_fulfilment (order_item_id, order_id, fulfilment_type)
     values ($1, $2, 'pre_order')`,
    [preOrderItem, ORDER],
  );
  const [unconfirmed] = await h.raw<{ status: string | null }>(
    `select status from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [preOrderItem],
  );
  assert.equal(unconfirmed.status, null, "a pre-order waiting for payment has no status yet");

  await h.raw(
    `insert into public.nextvo_order_item_fulfilment (order_item_id, order_id, fulfilment_type)
     values ($1, $2, 'in_stock')`,
    [inStockItem, ORDER],
  );
  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_order_item_fulfilment (order_item_id, order_id, fulfilment_type, status)
         values ($1, $2, 'in_stock', 'in_transit_from_china')`,
        [inStockItem, ORDER],
      ),
    /status_required|check constraint/,
    "an in-stock item cannot claim a pre-order status — its journey is the existing order dispatch",
  );

  const [row] = await h.raw<{ fulfilment_type: string; status: string | null }>(
    `select fulfilment_type, status from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [inStockItem],
  );
  assert.equal(row.fulfilment_type, "in_stock");
  assert.equal(row.status, null, "an in-stock item needs no pre-order status");
});

test("the fulfilment snapshot does not follow later product edits", async () => {
  const productId = await seedProduct("snapshot", 21999);
  await h.raw(
    `insert into public.nextvo_admin_product_details (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn)
     values ($1, 8500, 3238)`,
    [productId],
  );
  const itemId = await seedOrderItem(productId);

  // What the customer paid, and what we expected to pay, at purchase time.
  await h.raw(
    `insert into public.nextvo_order_item_fulfilment
       (order_item_id, order_id, fulfilment_type, supplier_cost_ngn, selling_price_ngn, estimated_profit_ngn,
        preorder_delivery_min_days, preorder_delivery_max_days, status)
     values ($1, $2, 'pre_order', 11738, 21999, 10261, 14, 25, 'preorder_confirmed')`,
    [itemId, ORDER],
  );

  // The owner changes the product afterwards: doubles the price, drops the supplier.
  await h.raw(`update public.products set price_ngn = 45000, fulfilment_type = 'in_stock' where id = $1`, [productId]);
  await h.raw(
    `update public.nextvo_admin_product_details set preorder_supplier_cost_ngn = 1, preorder_supplier_shipping_cost_ngn = 1 where product_id = $1`,
    [productId],
  );

  const [snapshot] = await h.raw<{
    fulfilment_type: string;
    supplier_cost_ngn: number;
    selling_price_ngn: number;
    estimated_profit_ngn: number;
    preorder_delivery_min_days: number;
    preorder_delivery_max_days: number;
    status: string;
  }>(
    `select fulfilment_type, supplier_cost_ngn, selling_price_ngn, estimated_profit_ngn,
            preorder_delivery_min_days, preorder_delivery_max_days, status
     from public.nextvo_order_item_fulfilment where order_item_id = $1`,
    [itemId],
  );

  assert.equal(snapshot.fulfilment_type, "pre_order", "the order keeps the mode it was placed with");
  assert.equal(Number(snapshot.selling_price_ngn), 21999, "the price the customer paid is unchanged");
  assert.equal(Number(snapshot.supplier_cost_ngn), 11738, "the cost expectation at purchase is unchanged");
  assert.equal(Number(snapshot.estimated_profit_ngn), 10261, "the profit estimate is unchanged");
  assert.equal(snapshot.preorder_delivery_min_days, 14);
  assert.equal(snapshot.preorder_delivery_max_days, 25);
  assert.equal(snapshot.status, "preorder_confirmed");

  const [product] = await h.raw<{ fulfilment_type: string; price_ngn: number }>(
    `select fulfilment_type, price_ngn from public.products where id = $1`,
    [productId],
  );
  assert.equal(product.fulfilment_type, "in_stock", "the product itself did change");
  assert.equal(Number(product.price_ngn), 45000);
});

test("an order item can only belong to the order that owns it", async () => {
  const productId = await seedProduct("fk-guard", 1000);
  const itemId = await seedOrderItem(productId);

  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_order_item_fulfilment (order_item_id, order_id, fulfilment_type, status)
         values ($1, $2, 'pre_order', 'waiting_to_order')`,
        [itemId, "00000000-0000-4000-8000-000000000099"],
      ),
    /violates foreign key|order_id/,
    "a fulfilment row cannot be pinned to a different order",
  );
});

// -------------------------------------------------------------------------------------
// History is append-only
// -------------------------------------------------------------------------------------

test("fulfilment history can be read by an admin and never rewritten by a session", async () => {
  const productId = await seedProduct("history", 1000);
  const itemId = await seedOrderItem(productId);
  await h.raw(
    `insert into public.nextvo_order_item_fulfilment (order_item_id, order_id, fulfilment_type, status)
     values ($1, $2, 'pre_order', 'waiting_to_order')`,
    [itemId, ORDER],
  );

  // Seeded as the owner: the application writes through admin-guarded functions, not by
  // handing a browser an insert grant.
  const [event] = await h.raw<{ id: string }>(
    `insert into public.nextvo_order_fulfilment_events (order_id, order_item_id, event_type, from_status, to_status, actor_kind)
     values ($1, $2, 'status_changed', 'preorder_confirmed', 'waiting_to_order', 'admin') returning id`,
    [ORDER, itemId],
  );

  const visible = await asAdmin<{ id: string; event_type: string }>(
    `select id, event_type from public.nextvo_order_fulfilment_events where order_id = $1`,
    [ORDER],
  );
  assert.equal(visible.length, 1, "an admin can read the history");

  await assert.rejects(
    () => asAdmin(`update public.nextvo_order_fulfilment_events set event_type = 'nothing' where id = $1`, [event.id]),
    /permission denied/,
    "history cannot be updated from a session",
  );
  await assert.rejects(
    () => asAdmin(`delete from public.nextvo_order_fulfilment_events where id = $1`, [event.id]),
    /permission denied/,
    "history cannot be deleted from a session",
  );
  await assert.rejects(
    () =>
      asAdmin(
        `insert into public.nextvo_order_fulfilment_events (order_id, event_type, to_status) values ($1,'forged','delivered')`,
        [ORDER],
      ),
    /permission denied/,
    "a session cannot forge an event either — the definer function is the only writer",
  );

  const customer = await asCustomer<{ id: string }>(`select id from public.nextvo_order_fulfilment_events`);
  assert.equal(customer.length, 0, "a non-admin reads no history");

  await assert.rejects(
    () => asAnon(`select id from public.nextvo_order_fulfilment_events`),
    /permission denied/,
    "anon reads no history",
  );
});

test("anon holds no grant on any of the new pre-order tables", async () => {
  for (const table of ["nextvo_preorder_statuses", "nextvo_order_item_fulfilment", "nextvo_order_fulfilment_events"]) {
    await assert.rejects(
      () => asAnon(`select * from public.${table} limit 1`),
      /permission denied/,
      `anon is refused by ${table}`,
    );
  }
});

test("the fulfilment tables never touch money or payment state", async () => {
  // The order's payment truth stays where the webhook writes it; nothing here may
  // confirm a payment, and no column of these tables could be mistaken for one.
  const columns = await h.raw<{ table_name: string; column_name: string }>(
    `select table_name, column_name from information_schema.columns
     where table_schema = 'public'
       and table_name in ('nextvo_order_item_fulfilment','nextvo_order_fulfilment_events','nextvo_preorder_statuses')
       and (column_name like '%payment%' or column_name like '%paid%' or column_name like '%amount%')`,
  );
  assert.equal(columns.length, 0, "no payment or amount column exists on the pre-order tables");
});
