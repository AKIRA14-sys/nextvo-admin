import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RANGE_DAYS, isForwardLooking, parseBoundary, parseRange } from "../src/lib/server/zenitsu/dates";
import { lagosDayRange, lagosDayStart } from "../src/lib/lagos-time";

/**
 * STEP 2 — dates and revenue accuracy.
 *
 * The failure this guards against is not a crash. It is an assistant that answers
 * "revenue last Tuesday" with today's figure, in a sentence that reads exactly like the
 * right answer. So the tests are mostly about what happens to a date the model got
 * wrong, and about which numbers are allowed to be called revenue at all.
 */

const NOW = new Date("2026-12-05T14:00:00Z"); // 15:00 in Lagos

// -------------------------------------------------------------------------------------
// Date parsing: unambiguous in, unambiguous out
// -------------------------------------------------------------------------------------

test("a Lagos calendar date becomes the right instant", () => {
  const start = parseBoundary("2026-12-04", "start");
  assert.ok(start instanceof Date);
  assert.equal(start.toISOString(), "2026-12-03T23:00:00.000Z", "Lagos midnight is 23:00 UTC the day before");

  const end = parseBoundary("2026-12-04", "end");
  assert.ok(end instanceof Date);
  assert.equal(end.toISOString(), "2026-12-04T23:00:00.000Z", "an exclusive end is the following Lagos midnight");
});

test("a single day requested as start and end covers exactly that day", () => {
  // The model commonly sends the same date for both ends when asked about one day.
  const range = parseRange({ start: "2026-12-04", end: "2026-12-04" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.ok(range.ok);
  assert.equal(range.start.toISOString(), "2026-12-03T23:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-12-04T23:00:00.000Z");
});

test("an impossible calendar date is rejected, not rolled forward", () => {
  // Date.UTC(2026, 1, 31) silently becomes 3 March. A revenue report for a day that does
  // not exist must fail, not quietly use a different one.
  assert.equal(parseBoundary("2026-02-31", "start"), "invalid");
  assert.equal(parseBoundary("2026-13-01", "start"), "invalid");
  assert.equal(parseBoundary("2026-12-32", "start"), "invalid");
});

test("prose and ambiguous formats are rejected", () => {
  for (const value of ["last tuesday", "Tuesday", "12/04/2026", "2026-12-04 10:00", "yesterday", "now", "2026"]) {
    assert.equal(parseBoundary(value, "start"), "invalid", `${value} must not parse`);
  }
});

test("a full ISO timestamp is used exactly as given", () => {
  const parsed = parseBoundary("2026-12-04T23:30:00Z", "start");
  assert.ok(parsed instanceof Date);
  assert.equal(parsed.toISOString(), "2026-12-04T23:30:00.000Z");
});

test("omitted dates fall back to the supplied default window", () => {
  const range = parseRange({}, { ...lagosDayRange(NOW), asOf: NOW });
  assert.ok(range.ok);
  assert.equal(range.start.toISOString(), lagosDayStart(NOW).toISOString());
});

test("a start date with no end covers that one day", () => {
  const range = parseRange({ start: "2026-12-01" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.ok(range.ok);
  assert.equal(range.start.toISOString(), "2026-11-30T23:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-12-01T23:00:00.000Z");
});

test("a bad date produces a failure that names the value, never a silent default", () => {
  const range = parseRange({ start: "last tuesday" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.equal(range.ok, false);
  assert.ok(!range.ok);
  assert.match(range.reason, /last tuesday/, "the reason must echo what was not understood");
  assert.match(range.reason, /YYYY-MM-DD/, "and say what format works");
});

test("an end before the start is refused", () => {
  const range = parseRange({ start: "2026-12-05", end: "2026-12-01" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.equal(range.ok, false);
  assert.ok(!range.ok);
  assert.match(range.reason, /after the start/);
});

test("an unbounded range is refused so one question cannot scan the whole ledger", () => {
  const range = parseRange({ start: "2020-01-01", end: "2026-12-05" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.equal(range.ok, false);
  assert.ok(!range.ok);
  assert.match(range.reason, new RegExp(String(MAX_RANGE_DAYS)));
});

test("a window ending in the future is flagged partial", () => {
  const range = parseRange({ start: "2026-12-05", end: "2026-12-20" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.ok(range.ok);
  assert.equal(isForwardLooking(range.end, NOW), true, "a running period must not be presented as final");

  const past = parseRange({ start: "2026-12-01", end: "2026-12-03" }, { ...lagosDayRange(NOW), asOf: NOW });
  assert.ok(past.ok);
  assert.equal(isForwardLooking(past.end, NOW), false);
});

// -------------------------------------------------------------------------------------
// Lagos day boundaries
// -------------------------------------------------------------------------------------

test("the Lagos day starts at 23:00 UTC the previous day", () => {
  // 00:30 Lagos on the 5th is 23:30 UTC on the 4th: the same Lagos day, one UTC day apart.
  const justAfterMidnight = new Date("2026-12-04T23:30:00Z");
  assert.equal(lagosDayStart(justAfterMidnight).toISOString(), "2026-12-04T23:00:00.000Z");
  assert.equal(lagosDayRange(justAfterMidnight).end.toISOString(), "2026-12-05T23:00:00.000Z");
});

test("anything before 23:00 UTC belongs to the previous Lagos day", () => {
  const lateOnThe4th = new Date("2026-12-04T22:59:59Z");
  assert.equal(lagosDayStart(lateOnThe4th).toISOString(), "2026-12-03T23:00:00.000Z");
});

test("Lagos has no DST, so the shift is constant year round", () => {
  for (const iso of ["2026-01-15T12:00:00Z", "2026-06-15T12:00:00Z", "2026-12-15T12:00:00Z"]) {
    const start = lagosDayStart(new Date(iso));
    assert.equal(start.toISOString().slice(14, 16), "00", `${iso} must land on a whole hour`);
    assert.ok(start.getUTCHours() === 23, "the previous UTC day at 23:00");
  }
});

// -------------------------------------------------------------------------------------
// Financial truth: what may be called revenue
// -------------------------------------------------------------------------------------

/**
 * A minimal stand-in for the Supabase client, shaped to record what was asked for.
 *
 * This is a TEST FIXTURE. It exists because the question here is which call a tool makes
 * and how it reads the answer — not what Postgres returns, which the SQL tests in
 * tests/sql cover against a real engine.
 */
type RpcCall = { name: string; args: Record<string, unknown> };

function fakeClient(options: {
  verifiedRevenue?: number;
  split?: Record<string, unknown>;
  splitError?: { message: string };
  tables?: Record<string, unknown[]>;
}) {
  const rpcCalls: RpcCall[] = [];
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      if (name === "nextvo_admin_verified_revenue")
        return Promise.resolve({ data: options.verifiedRevenue ?? 0, error: null });
      if (name === "nextvo_admin_order_totals") return Promise.resolve({ data: [], error: null });
      if (name === "nextvo_admin_revenue_split") {
        if (options.splitError) return Promise.resolve({ data: null, error: options.splitError });
        return Promise.resolve({ data: [options.split ?? {}], error: null });
      }
      return Promise.resolve({ data: [], error: null });
    },
    from(table: string) {
      const rows = options.tables?.[table] ?? [];
      const response = { data: rows, error: null };
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "gte", "lt", "gt", "in", "eq", "order", "limit"]) {
        chain[method] = () => chain;
      }
      // Awaiting the builder resolves to the response.
      chain.then = (resolve: (value: unknown) => unknown) => resolve(response);
      return chain;
    },
  };
  return { client, rpcCalls };
}

test("revenue is reported only from the verified ledger, and named as such", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client } = fakeClient({ verifiedRevenue: 125000, split: { verified_ngn: 125000, pending_ngn: 4000 } });

  const result = await runTool(
    { name: "revenue_summary", args: { start: "2026-12-01", end: "2026-12-05" } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  assert.equal(result.data_available, true);
  const data = result.data as Record<string, unknown>;
  assert.equal(data.verified_paid_revenue_ngn, 125000);
  assert.ok(data.definitions, "every figure must carry its definition");
});

test("a failed revenue read is unavailable, not zero", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const client = {
    rpc: () => Promise.resolve({ data: null, error: { message: "connection closed" } }),
    from: () => ({ select: () => ({ gte: () => ({ lt: () => Promise.resolve({ data: [], error: null }) }) }) }),
  };

  const result = await runTool(
    { name: "revenue_summary", args: {} },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  assert.equal(result.data_available, false, "a failed read must never look like ₦0");
  assert.match(result.note ?? "", /connection closed/);
  assert.equal(result.data, undefined, "and must carry no figure at all");
});

test("a bad date makes the tool unavailable instead of quietly using today", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client, rpcCalls } = fakeClient({ verifiedRevenue: 999999 });

  const result = await runTool(
    { name: "revenue_summary", args: { start: "last tuesday" } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  assert.equal(result.data_available, false, "an unparseable date must not produce a number");
  assert.match(result.note ?? "", /last tuesday/);
  assert.equal(rpcCalls.length, 0, "and must not query at all with a guessed window");
});

test("a missing split migration degrades the breakdown but not revenue", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client } = fakeClient({
    verifiedRevenue: 50000,
    splitError: { message: "function public.nextvo_admin_revenue_split does not exist" },
  });

  const result = await runTool(
    { name: "revenue_summary", args: { start: "2026-12-01", end: "2026-12-05" } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  assert.equal(result.data_available, true, "revenue is still correct without the split");
  const data = result.data as Record<string, unknown>;
  assert.equal(data.verified_paid_revenue_ngn, 50000);
  assert.equal(data.settlement, null);
  assert.match(String(data.settlement_unavailable), /migration/, "the gap must be named, not shown as zeroes");
});

test("cash on delivery is reported apart from revenue", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client } = fakeClient({
    verifiedRevenue: 0,
    split: { verified_ngn: 0, cod_orders_awaiting: 3, outstanding_ngn: 75000 },
  });

  const result = await runTool(
    { name: "revenue_summary", args: {} },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  const data = result.data as Record<string, unknown>;
  assert.equal(data.verified_paid_revenue_ngn, 0, "no verified payment means zero revenue");
  const settlement = data.settlement as Record<string, number>;
  assert.equal(settlement.cash_on_delivery_orders_awaiting, 3);
  assert.equal(settlement.outstanding_ngn, 75000);
});

test("a period that has not finished is marked partial", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client } = fakeClient({ verifiedRevenue: 1000 });

  const today = await runTool(
    { name: "revenue_summary", args: {} },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );
  assert.equal((today.period as Record<string, unknown>)?.partial, true, "today is still running");

  const past = await runTool(
    // A finished period inside the shop's life. The old dates here (1–10 November) predate
    // the database, which the floor now refuses instead of reporting zeros.
    { name: "revenue_summary", args: { start: "2026-11-20", end: "2026-11-30" } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );
  assert.equal((past.period as Record<string, unknown>)?.partial, false, "a finished day is final");
});

test("every time-bounded tool reports its window and its timezone", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  for (const name of ["revenue_summary", "order_status_breakdown", "customer_registrations"] as const) {
    const { client } = fakeClient({ verifiedRevenue: 0 });
    const result = await runTool(
      { name, args: {} },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { supabase: client as any, now: () => NOW },
    );
    const period = result.period as Record<string, unknown> | undefined;
    assert.ok(period, `${name} must state its period`);
    assert.equal(period.timezone, "Africa/Lagos");
    assert.ok(typeof result.read_at === "string", "and when it was read");
  }
});

test("top products defaults to a 30-day window ending now", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client } = fakeClient({});

  const result = await runTool(
    { name: "top_products", args: {} },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  const period = result.period as { start: string; end: string };
  const days = (new Date(period.end).getTime() - new Date(period.start).getTime()) / 86400000;
  assert.ok(Math.abs(days - 30) < 0.01, `expected 30 days, got ${days}`);
});

test("top products labels its figure as gross, not as revenue", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const { client } = fakeClient({});

  const result = await runTool(
    { name: "top_products", args: {} },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: client as any, now: () => NOW },
  );

  const data = result.data as Record<string, unknown>;
  assert.equal(data.revenue_basis, "gross", "ordered value is never presented as revenue");
  assert.equal(data.excludes, "cancelled orders");
  // With no rows the tool must say so plainly rather than implying a failed read.
  assert.match(String(data.note), /real zero, not a failed read/i);
});
