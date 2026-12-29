import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildPreorderLocalFeeState,
  everyPreorderItemHasArrived,
  type PreorderLocalFeePayment,
  type PreorderLocalFeeRequest,
} from "../src/lib/preorder-local-fee";
import {
  PREORDER_LOCAL_FEE_RPC,
  cancelPreorderLocalFee,
  readPreorderLocalFee,
  requestPreorderLocalFee,
} from "../src/lib/server/preorder-local-fee";

const ORDER_ID = "0b3b1f9e-6f4e-4a5a-9d6e-1c2b3a4d5e6f";
const OTHER_ORDER_ID = "1c4c2a0a-7f5f-4b6b-8e7d-2c3b4a5d6e7f";

type DbError = { code?: string; message?: string };
type Result = { data: unknown; error: DbError | null };
type Rows = Record<string, unknown[]>;
type Call = { name: string; args: Record<string, unknown> };

function requestRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "request-1",
    order_id: ORDER_ID,
    amount_ngn: 2500,
    status: "requested",
    requested_at: "2026-12-10T10:00:00.000Z",
    created_at: "2026-12-10T10:00:00.000Z",
    updated_at: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function paymentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "payment-1",
    request_id: "request-1",
    order_id: ORDER_ID,
    provider: "paystack",
    payment_reference: "PSFEE123",
    amount_ngn: 2500,
    currency_code: "NGN",
    status: "pending",
    created_at: "2026-12-10T10:05:00.000Z",
    verified_at: null,
    ...overrides,
  };
}

function verifiedLedgerRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    order_id: ORDER_ID,
    provider: "paystack",
    payment_reference: "PSFEE123",
    status: "verified",
    verified_at: "2026-12-10T10:06:00.000Z",
    ...overrides,
  };
}

function requestModel(overrides: Partial<PreorderLocalFeeRequest> = {}): PreorderLocalFeeRequest {
  return {
    id: "request-1",
    orderId: ORDER_ID,
    amountNgN: 2500,
    status: "requested",
    active: true,
    requestedAt: "2026-12-10T10:00:00.000Z",
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: null,
    cancelledAt: null,
    ...overrides,
  };
}

function paymentModel(overrides: Partial<PreorderLocalFeePayment> = {}): PreorderLocalFeePayment {
  return {
    id: "payment-1",
    requestId: "request-1",
    orderId: ORDER_ID,
    provider: "paystack",
    paymentReference: "PSFEE123",
    amountNgN: 2500,
    currencyCode: "NGN",
    status: "pending",
    verified: false,
    createdAt: "2026-12-10T10:05:00.000Z",
    verifiedAt: null,
    ...overrides,
  };
}

class FakeQuery {
  private filters: [string, unknown][] = [];
  private sort: { column: string; ascending: boolean } | null = null;
  private limitCount: number | null = null;

  constructor(private readonly source: () => Promise<Result>) {}

  select(columns?: string): this {
    void columns;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }

  order(column: string, options: { ascending?: boolean } = {}): this {
    this.sort = { column, ascending: options.ascending !== false };
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  private async run(): Promise<Result> {
    const result = await this.source();
    if (result.error || !Array.isArray(result.data)) return result;
    let rows = result.data.filter((row) => {
      if (!row || typeof row !== "object") return true;
      const record = row as Record<string, unknown>;
      return this.filters.every(([column, value]) => record[column] === value);
    });
    if (this.sort) {
      const { column, ascending } = this.sort;
      rows = [...rows].sort((left, right) => {
        const a = String((left as Record<string, unknown>)[column] ?? "");
        const b = String((right as Record<string, unknown>)[column] ?? "");
        return (a < b ? -1 : a > b ? 1 : 0) * (ascending ? 1 : -1);
      });
    }
    if (this.limitCount !== null) rows = rows.slice(0, this.limitCount);
    return { ...result, data: rows };
  }

  async maybeSingle(): Promise<Result> {
    const result = await this.run();
    return { ...result, data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data };
  }

  then(onfulfilled: (value: Result) => unknown, onrejected?: (reason: unknown) => unknown): Promise<unknown> {
    return this.run().then(onfulfilled, onrejected);
  }
}

type FakeState = {
  rows: Rows;
  ready: unknown;
  readinessError: DbError | null;
  tableErrors: Record<string, DbError>;
  onRequest?: (args: Record<string, unknown>) => Promise<Result> | Result;
  onCancel?: (args: Record<string, unknown>) => Promise<Result> | Result;
};

function fixture(overrides: Partial<FakeState> = {}) {
  const state: FakeState = {
    rows: {
      orders: [
        {
          id: ORDER_ID,
          customer_name: "Private customer",
          supplier_cost_ngn: 999999,
        },
      ],
      preorder_local_fee_requests: [],
      preorder_local_fee_payments: [],
      nextvo_verified_payments: [],
      nextvo_order_item_fulfilment: [
        { order_item_id: "item-1", fulfilment_type: "pre_order", status: "arrived_in_nigeria" },
      ],
      nextvo_order_fulfilment_events: [
        {
          id: "event-1",
          order_item_id: "item-1",
          event_type: "status_changed",
          from_status: "in_transit_from_china",
          to_status: "arrived_in_nigeria",
          actor_kind: "admin",
          created_at: "2026-12-10T09:00:00.000Z",
          detail: { confidential: "do not return" },
        },
      ],
    },
    ready: true,
    readinessError: null,
    tableErrors: {},
    ...overrides,
  };
  // These are child rows in the real schema and therefore carry order_id. Keep
  // the fixture faithful to the `.eq("order_id", …)` queries under test.
  for (const table of ["nextvo_order_item_fulfilment", "nextvo_order_fulfilment_events"]) {
    state.rows[table] = (state.rows[table] ?? []).map((row) =>
      row && typeof row === "object" && !Array.isArray(row) ? { order_id: ORDER_ID, ...row } : row,
    );
  }
  const calls: Call[] = [];
  const client = {
    from(table: string) {
      return new FakeQuery(async () => ({
        data: state.rows[table] ?? [],
        error: state.tableErrors[table] ?? null,
      }));
    },
    async rpc(name: string, args: Record<string, unknown>): Promise<Result> {
      calls.push({ name, args });
      if (name === PREORDER_LOCAL_FEE_RPC.readiness) {
        return { data: state.readinessError ? null : state.ready, error: state.readinessError };
      }
      if (name === PREORDER_LOCAL_FEE_RPC.request && state.onRequest) return state.onRequest(args);
      if (name === PREORDER_LOCAL_FEE_RPC.cancel && state.onCancel) return state.onCancel(args);
      return { data: { ok: true }, error: null };
    },
  } as unknown as SupabaseClient;
  return { state, client, calls };
}

function okResult(result: Awaited<ReturnType<typeof readPreorderLocalFee>>) {
  if (!result.ok) throw new Error(result.error);
  return result.fee;
}

test("the pure state model covers pending, requested, paid and cancelled without trusting paid_at", () => {
  const base = {
    orderId: ORDER_ID,
    fulfilment: [{ fulfilment_type: "pre_order", status: "arrived_in_nigeria" }],
    fulfilmentEvents: [],
    databaseReady: true,
  };
  assert.equal(buildPreorderLocalFeeState({ ...base, requests: [], payments: [] }).feeStatus, "pending");
  assert.equal(
    buildPreorderLocalFeeState({ ...base, requests: [requestModel()], payments: [] }).feeStatus,
    "requested",
  );
  assert.equal(
    buildPreorderLocalFeeState({
      ...base,
      requests: [requestModel()],
      payments: [paymentModel({ status: "pending", verified: false })],
    }).feeStatus,
    "requested",
  );
  assert.equal(
    buildPreorderLocalFeeState({
      ...base,
      requests: [requestModel()],
      payments: [paymentModel({ status: "verified", verified: true, verifiedAt: "2026-12-10T10:06:00.000Z" })],
    }).feeStatus,
    "paid",
  );
  assert.equal(
    buildPreorderLocalFeeState({
      ...base,
      requests: [requestModel({ status: "cancelled", active: false })],
      payments: [],
    }).feeStatus,
    "cancelled",
  );
});

test("mixed orders wait for every pre-order line, and later states count as arrived", () => {
  assert.equal(
    everyPreorderItemHasArrived([
      { fulfilment_type: "in_stock", status: null },
      { fulfilment_type: "pre_order", status: "arrived_in_nigeria" },
      { fulfilment_type: "pre_order", status: "with_speedaf" },
    ]),
    true,
  );
  assert.equal(
    everyPreorderItemHasArrived([
      { fulfilment_type: "pre_order", status: "arrived_in_nigeria" },
      { fulfilment_type: "pre_order", status: "in_transit_from_china" },
    ]),
    false,
  );
  assert.equal(everyPreorderItemHasArrived([{ fulfilment_type: "in_stock", status: "delivered" }]), false);
});

test("a sanitized read returns fee fields but no order, supplier, cost or event-detail data", async () => {
  const { client } = fixture({
    rows: {
      orders: [{ id: ORDER_ID, customer_name: "Private customer", supplier_cost_ngn: 999999 }],
      preorder_local_fee_requests: [requestRow({ supplier_name: "Secret Supplier", supplier_cost_ngn: 123456 })],
      preorder_local_fee_payments: [paymentRow({ status: "verified", verified_at: "2026-12-10T10:06:00.000Z" })],
      nextvo_verified_payments: [verifiedLedgerRow()],
      nextvo_order_item_fulfilment: [
        { order_item_id: "item-1", fulfilment_type: "pre_order", status: "arrived_in_nigeria", supplier_cost_ngn: 1 },
      ],
      nextvo_order_fulfilment_events: [
        {
          id: "event-1",
          event_type: "status_changed",
          to_status: "arrived_in_nigeria",
          actor_kind: "admin",
          created_at: "2026-12-10T09:00:00.000Z",
          detail: { confidential: "do not return" },
        },
      ],
    },
  });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  const serialized = JSON.stringify(fee);
  assert.equal(fee.feeStatus, "paid");
  assert.equal(fee.payments[0]?.paymentReference, "PSFEE123");
  assert.equal(fee.payments[0]?.verified, true);
  assert.equal(fee.everyPreorderItemArrived, true);
  assert.doesNotMatch(
    serialized,
    /Private customer|Secret Supplier|999999|123456|do not return|supplier_cost|customer_name|detail/,
  );
  assert.equal("order" in fee, false);
});

test("readiness false blocks the request RPC even when the UI rows look arrived", async () => {
  const { client, calls } = fixture({ ready: false });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.databaseReady, false);
  assert.equal(fee.canRequest, false);
  const result = await requestPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "FEE_NOT_READY");
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.request).length, 0);
});

test("a missing or malformed readiness response fails closed", async () => {
  const { client, calls } = fixture({ readinessError: { code: "42883", message: "missing function" } });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.databaseReady, null);
  assert.equal(fee.readinessKnown, false);
  assert.equal(fee.canRequest, false);
  assert.match(fee.warning ?? "", /readiness/i);
  const result = await requestPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.request).length, 0);
});

test("contradictory item arrival and database readiness disable the request", async () => {
  const { client, calls } = fixture({
    ready: true,
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [],
      preorder_local_fee_payments: [],
      nextvo_order_item_fulfilment: [{ fulfilment_type: "pre_order", status: "in_transit_from_china" }],
      nextvo_order_fulfilment_events: [],
    },
  });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.databaseReady, true);
  assert.equal(fee.everyPreorderItemArrived, false);
  assert.equal(fee.canRequest, false);
  assert.match(fee.warning ?? "", /disagree/i);
  const result = await requestPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.request).length, 0);
});

test("a refused readiness payload cannot smuggle in a ready boolean", async () => {
  const { client } = fixture({ ready: { ok: false, ready: true, error: "not ready" } });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.databaseReady, null);
  assert.equal(fee.canRequest, false);
});

test("a confirmed request uses the proposed RPC and re-reads the new active request", async () => {
  const { client, calls, state } = fixture({
    onRequest(args) {
      assert.equal(args.p_order_id, ORDER_ID);
      assert.equal(args.p_confirm, true);
      state.rows.preorder_local_fee_requests.push(requestRow());
      return { data: { ok: true }, error: null };
    },
  });
  const result = await requestPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.fee.feeStatus, "requested");
    assert.equal(result.fee.activeRequestCount, 1);
  }
  const write = calls.find((call) => call.name === PREORDER_LOCAL_FEE_RPC.request);
  assert.deepEqual(write?.args, { p_order_id: ORDER_ID, p_confirm: true });
});

test("an active request prevents a duplicate before any write RPC", async () => {
  const { client, calls } = fixture({
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [requestRow()],
      preorder_local_fee_payments: [],
      nextvo_order_item_fulfilment: [{ fulfilment_type: "pre_order", status: "arrived_in_nigeria" }],
      nextvo_order_fulfilment_events: [],
    },
  });
  const result = await requestPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "FEE_DUPLICATE_REQUEST");
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.request).length, 0);
});

test("two existing active requests are surfaced as duplicates and block another request", () => {
  const fee = buildPreorderLocalFeeState({
    orderId: ORDER_ID,
    requests: [requestModel({ id: "r1" }), requestModel({ id: "r2" })],
    payments: [],
    fulfilment: [{ fulfilment_type: "pre_order", status: "arrived_in_nigeria" }],
    fulfilmentEvents: [],
    databaseReady: true,
  });
  assert.equal(fee.duplicateActive, true);
  assert.equal(fee.activeRequestCount, 2);
  assert.equal(fee.canRequest, false);
  assert.equal(fee.canCancel, false);
});

test("an unpaid single request can be cancelled only with the confirmation argument", async () => {
  const { client, calls, state } = fixture({
    ready: false,
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [requestRow()],
      preorder_local_fee_payments: [],
      nextvo_order_item_fulfilment: [{ fulfilment_type: "pre_order", status: "in_transit_from_china" }],
      nextvo_order_fulfilment_events: [],
    },
    onCancel(args) {
      assert.equal(args.p_order_id, ORDER_ID);
      assert.equal(args.p_confirm, true);
      state.rows.preorder_local_fee_requests = [
        requestRow({ status: "cancelled", cancelled_at: "2026-12-11T10:00:00.000Z" }),
      ];
      return { data: { ok: true }, error: null };
    },
  });
  const result = await cancelPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.fee.feeStatus, "cancelled");
    assert.equal(result.fee.activeRequestCount, 0);
  }
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.cancel).length, 1);
});

test("a verified Paystack payment makes the fee paid and prevents cancellation", async () => {
  const { client, calls } = fixture({
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [requestRow()],
      preorder_local_fee_payments: [paymentRow({ status: "pending" })],
      nextvo_verified_payments: [verifiedLedgerRow()],
      nextvo_order_item_fulfilment: [{ fulfilment_type: "pre_order", status: "arrived_in_nigeria" }],
      nextvo_order_fulfilment_events: [],
    },
  });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.feeStatus, "paid");
  assert.equal(fee.hasVerifiedPayment, true);
  assert.equal(fee.canCancel, false);
  const result = await cancelPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "FEE_CANNOT_CANCEL_PAYMENT");
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.cancel).length, 0);
});

test("a fee row claiming verified without a matching ledger row stays unverified", async () => {
  const { client, calls } = fixture({
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [requestRow()],
      preorder_local_fee_payments: [paymentRow({ status: "verified" })],
      nextvo_verified_payments: [],
      nextvo_order_item_fulfilment: [{ fulfilment_type: "pre_order", status: "arrived_in_nigeria" }],
      nextvo_order_fulfilment_events: [],
    },
  });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.payments[0]?.verified, false);
  assert.equal(fee.payments[0]?.status, "unverified");
  assert.equal(fee.feeStatus, "requested");
  assert.equal(fee.hasOpenPayment, true);
  const result = await cancelPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.cancel).length, 0);
});

test("a pending payment with paid_at is not verified and cannot be cancelled", async () => {
  const { client, calls } = fixture({
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [requestRow()],
      preorder_local_fee_payments: [paymentRow({ status: "pending", paid_at: "2026-12-10T10:06:00.000Z" })],
      nextvo_order_item_fulfilment: [{ fulfilment_type: "pre_order", status: "arrived_in_nigeria" }],
      nextvo_order_fulfilment_events: [],
    },
  });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.payments[0]?.verified, false);
  assert.equal(fee.payments[0]?.verifiedAt, null);
  assert.equal(fee.hasOpenPayment, true);
  assert.equal(fee.canCancel, false);
  const result = await cancelPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  assert.equal(calls.filter((call) => call.name === PREORDER_LOCAL_FEE_RPC.cancel).length, 0);
});

test("a write that does not change database state is not reported as success", async () => {
  const { client } = fixture({ onRequest: () => ({ data: { ok: true }, error: null }) });
  const result = await requestPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "FEE_REQUEST_UNCONFIRMED");
});

test("missing fee tables return a safe prerequisite error", async () => {
  const { client } = fixture({ tableErrors: { preorder_local_fee_requests: { code: "42P01", message: "missing" } } });
  const result = await readPreorderLocalFee(client, ORDER_ID);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 503);
    assert.equal(result.code, "FEE_PREREQUISITES_MISSING");
    assert.doesNotMatch(result.error, /missing|42P01/);
  }
});

test("the HTTP route keeps both methods behind the Admin session and requires literal confirmation", () => {
  const route = readFileSync("src/app/api/preorders/orders/[id]/local-fee/route.ts", "utf8");
  assert.equal(route.match(/isAuthorizedAdmin\(user\)/g)?.length, 2);
  assert.ok(route.includes("getSupabaseServerClient"));
  assert.ok(!route.includes("getSupabaseAdminClient"));
  assert.ok(route.includes("confirmed: z.literal(true)"));
  assert.ok(route.includes('z.enum(["request", "cancel"])'));
  assert.ok(route.includes(".strict()"));
});

test("both Admin detail surfaces mount the isolated panel and refresh their order details", () => {
  const preorder = readFileSync("src/app/(admin)/preorders/orders/[id]/page.tsx", "utf8");
  const general = readFileSync("src/app/(admin)/orders/[id]/page.tsx", "utf8");
  for (const page of [preorder, general]) {
    assert.ok(page.includes("PreorderLocalFeePanel"));
    assert.ok(page.includes("onOrderChanged={load}"));
  }
  const server = readFileSync("src/lib/server/preorder-local-fee.ts", "utf8");
  assert.ok(server.includes('select("id,order_item_id,event_type,from_status,to_status,actor_kind,created_at")'));
  assert.ok(!server.includes("nextvo_admin_product_details"));
  assert.ok(!server.includes("supplier_cost_ngn"));
});

test("a row from another order is never projected into this order's fee view", async () => {
  const { client } = fixture({
    rows: {
      orders: [{ id: ORDER_ID }],
      preorder_local_fee_requests: [requestRow({ order_id: OTHER_ORDER_ID })],
      preorder_local_fee_payments: [],
      nextvo_order_item_fulfilment: [],
      nextvo_order_fulfilment_events: [],
    },
  });
  const fee = okResult(await readPreorderLocalFee(client, ORDER_ID));
  assert.equal(fee.requests.length, 0);
  assert.equal(fee.feeStatus, "pending");
});
