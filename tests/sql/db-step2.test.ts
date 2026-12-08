import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 2 verification against a real Postgres.
 *
 * The questions here are the ones that cannot be answered by reading SQL: does a payment
 * settled at 23:30 UTC land on the right Lagos day, and does the settlement split ever
 * let money that has not arrived be called revenue.
 */

let h: Harness;
const ADMIN = "44444444-4444-4444-8444-444444444444";
const OTHER_ADMIN = "55555555-5555-4555-8555-555555555555";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);

/**
 * The date part of a `date` column, as YYYY-MM-DD.
 *
 * The driver hands back a JavaScript Date for a `date`, and `String(date).slice(0, 10)`
 * yields "Sat Dec 0", which silently compares unequal to every real key. Normalising in
 * one place stops that from looking like a revenue bug.
 */
function dayKey(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

before(async () => {
  h = await createHarness();
  await h.raw(`insert into auth.users (id, email) values ($1, 'bi@nextvo.test'), ($2, 'other@nextvo.test')`, [
    ADMIN,
    OTHER_ADMIN,
  ]);
});

after(async () => {
  await h?.close();
});

/** Inserts an order in a fixed window and returns its id. */
async function seedOrder(options: {
  total: number;
  balanceDue?: number;
  status?: string;
  createdAt?: string;
}): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.orders (customer_name, customer_email, status, total_amount_ngn, balance_due_ngn, created_at)
     values ('Test Buyer', 'buyer@nextvo.test', $1, $2, $3, coalesce($4::timestamptz, now()))
     returning id`,
    [options.status ?? "pending", options.total, options.balanceDue ?? options.total, options.createdAt ?? null],
  );
  return row.id;
}

/** Records a payment in the verified ledger. */
async function seedPayment(options: {
  orderId: string;
  reference: string;
  amount: number;
  status: "pending" | "verified" | "failed" | "refunded";
  verifiedAt?: string | null;
  method?: string;
  createdAt?: string;
}) {
  await h.raw(
    `insert into public.nextvo_verified_payments
       (provider, payment_reference, order_id, amount, currency_code, payment_method, status, verified_at, created_at)
     values ('paystack', $1, $2, $3, 'NGN', $4, $5, $6, coalesce($7::timestamptz, now()))`,
    [
      options.reference,
      options.orderId,
      options.amount,
      options.method ?? "card",
      options.status,
      // undefined, not null: null is meaningful here (an unverified row) and must stay
      // null rather than be replaced with now() by a coalesce.
      options.verifiedAt,
      options.createdAt ?? null,
    ],
  );
}

// -------------------------------------------------------------------------------------
// The Lagos bucket fix
// -------------------------------------------------------------------------------------

test("a payment settled just before UTC midnight counts on the Lagos day it actually settled", async () => {
  // 23:30 UTC on 4 Dec is 00:30 on 5 Dec in Lagos. The owner saw the alert at 00:30.
  const orderId = await seedOrder({ total: 50000, createdAt: "2026-12-04T10:00:00Z" });
  await seedPayment({
    orderId,
    reference: "lagos-boundary-1",
    amount: 50000,
    status: "verified",
    verifiedAt: "2026-12-04T23:30:00Z",
    createdAt: "2026-12-04T23:30:00Z",
  });

  const rows = await asAdmin<{ revenue_date: string; revenue_ngn: string }>(
    `select * from public.nextvo_admin_verified_revenue_by_day('2026-12-04T00:00:00Z','2026-12-06T00:00:00Z')`,
  );

  const byDate = new Map(rows.map((row) => [dayKey(row.revenue_date), Number(row.revenue_ngn)]));
  assert.equal(byDate.get("2026-12-05"), 50000, "the 5th in Lagos is where this belongs");
  assert.equal(byDate.get("2026-12-04"), undefined, "and it must not also appear on the 4th");
});

test("a payment inside the UTC day it was made stays on that day in Lagos", async () => {
  const orderId = await seedOrder({ total: 20000, createdAt: "2026-12-06T08:00:00Z" });
  await seedPayment({
    orderId,
    reference: "mid-day-1",
    amount: 20000,
    status: "verified",
    verifiedAt: "2026-12-06T08:00:00Z",
    createdAt: "2026-12-06T08:00:00Z",
  });

  const rows = await asAdmin<{ revenue_date: string; revenue_ngn: string }>(
    `select * from public.nextvo_admin_verified_revenue_by_day('2026-12-06T00:00:00Z','2026-12-07T00:00:00Z')`,
  );
  assert.equal(rows.length, 1);
  assert.equal(dayKey(rows[0].revenue_date), "2026-12-06");
  assert.equal(Number(rows[0].revenue_ngn), 20000);
});

test("the daily figures add up to the period total", async () => {
  const start = "2026-12-01T00:00:00Z";
  const end = "2026-12-20T00:00:00Z";

  const [total] = await asAdmin<{ nextvo_admin_verified_revenue: string }>(
    `select public.nextvo_admin_verified_revenue($1, $2) as nextvo_admin_verified_revenue`,
    [start, end],
  );
  const days = await asAdmin<{ revenue_ngn: string }>(
    `select * from public.nextvo_admin_verified_revenue_by_day($1, $2)`,
    [start, end],
  );

  const summed = days.reduce((sum, row) => sum + Number(row.revenue_ngn), 0);
  assert.equal(summed, Number(total.nextvo_admin_verified_revenue), "the chart and the headline must agree");
});

// -------------------------------------------------------------------------------------
// Only verified money is revenue
// -------------------------------------------------------------------------------------

test("pending, failed and refunded payments are never revenue", async () => {
  const orderId = await seedOrder({ total: 90000, createdAt: "2026-12-10T10:00:00Z" });
  await seedPayment({
    orderId,
    reference: "pend-1",
    amount: 30000,
    status: "pending",
    createdAt: "2026-12-10T10:00:00Z",
  });
  await seedPayment({
    orderId,
    reference: "fail-1",
    amount: 30000,
    status: "failed",
    createdAt: "2026-12-10T10:00:00Z",
  });
  // The table's invariant is (status = 'verified') = (verified_at is not null), so a
  // refunded row must have verified_at = null. That means a reversal records that money
  // went back but not when it originally arrived; the refund is windowed by created_at.
  // Recorded as a limitation in the Stage 2 report rather than worked around here,
  // because relaxing this constraint is a schema change the owner should approve.
  await seedPayment({
    orderId,
    reference: "refund-1",
    amount: 30000,
    status: "refunded",
    createdAt: "2026-12-10T10:00:00Z",
  });

  const [revenue] = await asAdmin<{ nextvo_admin_verified_revenue: string }>(
    `select public.nextvo_admin_verified_revenue('2026-12-10T00:00:00Z','2026-12-11T00:00:00Z') as nextvo_admin_verified_revenue`,
  );
  assert.equal(Number(revenue.nextvo_admin_verified_revenue), 0, "none of these is money received");

  const [split] = await asAdmin<{
    verified_ngn: string;
    pending_ngn: string;
    failed_ngn: string;
    refunded_ngn: string;
  }>(`select * from public.nextvo_admin_revenue_split('2026-12-10T00:00:00Z','2026-12-11T00:00:00Z')`);

  assert.equal(Number(split.verified_ngn), 0);
  assert.equal(Number(split.pending_ngn), 30000);
  assert.equal(Number(split.failed_ngn), 30000);
  assert.equal(Number(split.refunded_ngn), 30000);
});

test("the split's verified figure matches the single-figure function", async () => {
  const start = "2026-12-01T00:00:00Z";
  const end = "2026-12-20T00:00:00Z";

  const [single] = await asAdmin<{ nextvo_admin_verified_revenue: string }>(
    `select public.nextvo_admin_verified_revenue($1,$2) as nextvo_admin_verified_revenue`,
    [start, end],
  );
  const [split] = await asAdmin<{ verified_ngn: string }>(`select * from public.nextvo_admin_revenue_split($1,$2)`, [
    start,
    end,
  ]);

  // These window on different columns by design (verified_at vs created_at), so they can
  // differ at a boundary. They must not differ in the middle of the period.
  assert.equal(Number(split.verified_ngn), Number(single.nextvo_admin_verified_revenue));
});

test("a part-paid order reports the balance still owed, separately from revenue", async () => {
  const orderId = await seedOrder({ total: 80000, balanceDue: 30000, createdAt: "2026-12-12T09:00:00Z" });
  await seedPayment({
    orderId,
    reference: "part-1",
    amount: 50000,
    status: "verified",
    verifiedAt: "2026-12-12T09:05:00Z",
    createdAt: "2026-12-12T09:05:00Z",
  });

  const [split] = await asAdmin<{ verified_ngn: string; order_value_ngn: string; outstanding_ngn: string }>(
    `select * from public.nextvo_admin_revenue_split('2026-12-12T00:00:00Z','2026-12-13T00:00:00Z')`,
  );

  assert.equal(Number(split.verified_ngn), 50000, "received");
  assert.equal(Number(split.order_value_ngn), 80000, "ordered");
  assert.equal(Number(split.outstanding_ngn), 30000, "still owed");
});

test("cash on delivery is counted as awaiting, never as revenue", async () => {
  const orderId = await seedOrder({ total: 45000, balanceDue: 45000, createdAt: "2026-12-14T09:00:00Z" });
  await seedPayment({
    orderId,
    reference: "cod-1",
    amount: 45000,
    status: "pending",
    method: "Cash on Delivery",
    createdAt: "2026-12-14T09:00:00Z",
  });

  const [split] = await asAdmin<{ verified_ngn: string; cod_orders_awaiting: string; outstanding_ngn: string }>(
    `select * from public.nextvo_admin_revenue_split('2026-12-14T00:00:00Z','2026-12-15T00:00:00Z')`,
  );

  assert.equal(Number(split.verified_ngn), 0, "cash in a rider's pocket is not revenue yet");
  assert.equal(Number(split.cod_orders_awaiting), 1);
  assert.equal(Number(split.outstanding_ngn), 45000);
});

test("a cancelled order is not counted as order value", async () => {
  await seedOrder({ total: 60000, status: "cancelled", createdAt: "2026-12-16T09:00:00Z" });

  const [split] = await asAdmin<{ order_value_ngn: string; order_count: string }>(
    `select * from public.nextvo_admin_revenue_split('2026-12-16T00:00:00Z','2026-12-17T00:00:00Z')`,
  );

  assert.equal(Number(split.order_value_ngn), 0);
  assert.equal(Number(split.order_count), 0);
});

test("an empty period reports zero, not an error", async () => {
  const [split] = await asAdmin<{ verified_ngn: string; order_count: string }>(
    `select * from public.nextvo_admin_revenue_split('2019-01-01T00:00:00Z','2019-01-02T00:00:00Z')`,
  );
  assert.equal(Number(split.verified_ngn), 0);
  assert.equal(Number(split.order_count), 0);
});

// -------------------------------------------------------------------------------------
// Authorization on the new function
// -------------------------------------------------------------------------------------

test("a non-admin cannot read the split", async () => {
  await assert.rejects(
    () =>
      h.as(
        "authenticated",
        OTHER_ADMIN,
        `select * from public.nextvo_admin_revenue_split('2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')`,
        [],
        {},
      ),
    /Administrator access required/i,
  );
});

test("anon cannot read the split or the daily figures", async () => {
  await assert.rejects(
    () =>
      h.as(
        "anon",
        null,
        `select * from public.nextvo_admin_revenue_split('2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')`,
        [],
      ),
    /permission denied|Administrator access required/i,
  );
  await assert.rejects(
    () =>
      h.as(
        "anon",
        null,
        `select * from public.nextvo_admin_verified_revenue_by_day('2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')`,
        [],
      ),
    /permission denied|Administrator access required/i,
  );
});

test("the split cannot be used to read another admin's data", async () => {
  // It is a store-wide aggregate by design — there is one store — but it must still
  // refuse an account that is not an administrator, even a real signed-in user.
  await assert.rejects(
    () =>
      h.as(
        "authenticated",
        OTHER_ADMIN,
        `select * from public.nextvo_admin_verified_revenue_by_day('2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')`,
        [],
        {},
      ),
    /Administrator access required/i,
  );
});

test("a negative payment cannot be written to the ledger", async () => {
  const orderId = await seedOrder({ total: 1000, createdAt: "2026-12-18T09:00:00Z" });
  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
         values ('paystack','negative-1',$1,-500,'verified', now())`,
        [orderId],
      ),
    /check constraint|violates/i,
  );
});

test("a verified row must have a verification time, and an unverified one must not", async () => {
  const orderId = await seedOrder({ total: 1000, createdAt: "2026-12-19T09:00:00Z" });

  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status)
         values ('paystack','no-verified-at',$1,1000,'verified')`,
        [orderId],
      ),
    /check constraint|violates/i,
    "verified money must record when it became verified",
  );

  await assert.rejects(
    () =>
      h.raw(
        `insert into public.nextvo_verified_payments (provider, payment_reference, order_id, amount, status, verified_at)
         values ('paystack','failed-with-time',$1,1000,'failed', now())`,
        [orderId],
      ),
    /check constraint|violates/i,
    "a failed payment must not claim a verification time",
  );
});
