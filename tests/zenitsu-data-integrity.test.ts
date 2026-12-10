/**
 * The shop's real numbers, and the real edges of its history.
 *
 * Two separate failures are covered here.
 *
 * The first is invented figures: a suggestion that the assistant could "make up" the
 * catalogue — it once reported 42 products against a catalogue of 18.
 *
 * The second is invented history: the database was created on 11 November 2026, so a
 * question about 2024 has no answer. Reporting ₦0 for it would be a lie dressed as a
 * number; these tests require the assistant to say the shop did not exist yet.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { runTool } from "../src/lib/server/zenitsu/tools";
import { endsBeforeShopStart, shopStartInstant } from "../src/lib/server/zenitsu/dates";

const NOW = new Date("2026-12-05T14:00:00Z"); // 15:00 in Lagos

/** Counts products the way Supabase's head+count request does: one query per count. */
function catalogClient(counts: { total: number; active: number; inactive: number }) {
  let issued = 0;
  const client = {
    from: () => {
      issued += 1;
      const index = issued;
      const chain = {
        select: () => chain,
        // The tool issues: total, then active (eq), then inactive (eq), in that order.
        eq: async () => {
          const value = index === 2 ? counts.active : counts.inactive;
          return { count: value, data: null, error: null };
        },
        then: async (resolve: (v: unknown) => unknown) =>
          resolve({ count: index === 1 ? counts.total : 0, data: null, error: null }),
      };
      return chain;
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return client as any;
}

function fakeClient() {
  return {
    // Revenue comes back as a scalar; the totals and split RPCs come back as rows. The
    // shape matters: a scalar where a table is expected throws, and a thrown tool looks
    // like an unavailable one.
    rpc: async (name: string) =>
      name === "nextvo_admin_verified_revenue" ? { data: 0, error: null } : { data: [], error: null },
    from: () => ({
      select: () => ({
        gte: () => ({ lt: async () => ({ data: [], error: null }) }),
        eq: () => ({ lte: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }),
        order: () => ({ limit: async () => ({ data: [], error: null }) }),
      }),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

test("catalog_summary reports the real catalogue count", async () => {
  const result = await runTool(
    { name: "catalog_summary", args: {} },
    { supabase: catalogClient({ total: 18, active: 18, inactive: 0 }), now: () => NOW },
  );

  assert.equal(result.data_available, true);
  const data = result.data as Record<string, number>;
  assert.equal(data.total_products, 18, "the catalogue holds 18 products");
  assert.equal(data.active_products, 18, "all 18 are active");
  assert.equal(data.inactive_products, 0);
});

test("catalog_summary never calls itself revenue", async () => {
  const result = await runTool(
    { name: "catalog_summary", args: {} },
    { supabase: catalogClient({ total: 18, active: 15, inactive: 3 }), now: () => NOW },
  );

  const note = String((result.data as Record<string, unknown>).note ?? "");
  assert.match(note, /not sales/i, "the result says a catalogue is not sales");
  assert.match(note, /no revenue/i, "and that owning stock earns nothing");
  assert.equal("revenue_ngn" in (result.data as object), false, "it reports no money at all");
});

test("a range entirely before the shop existed is refused, not answered with zero", async () => {
  const result = await runTool(
    { name: "revenue_summary", args: { start: "2025-01-01", end: "2025-12-31" } },
    { supabase: fakeClient(), now: () => NOW },
  );

  assert.equal(result.data_available, false, "there is no 2025 revenue to report");
  assert.match(String(result.note), /11 November 2026/i, "the reply names when the shop started");
  assert.match(String(result.note), /did not exist/i, "and says plainly that it did not exist");
});

test("2024 is refused as well as 2025", async () => {
  for (const [start, end] of [
    ["2024-01-01", "2024-12-31"],
    ["2025-06-01", "2025-06-30"],
    ["2026-11-01", "2026-11-10"],
  ]) {
    const result = await runTool(
      { name: "order_status_breakdown", args: { start, end } },
      { supabase: fakeClient(), now: () => NOW },
    );
    assert.equal(result.data_available, false, `${start}..${end} predates the database`);
  }
});

test("a period that starts before the shop is trimmed, not refused", async () => {
  // "This year" in December 2026 begins in January, long before the shop existed, but the
  // part from 11 November is real and must still be answered.
  const result = await runTool(
    { name: "revenue_summary", args: { start: "2026-01-01", end: "2026-12-01" } },
    { supabase: fakeClient(), now: () => NOW },
  );

  assert.equal(result.data_available, true, "the part that exists is reported");
  const period = result.period as Record<string, unknown>;
  assert.equal(period.starts_before_shop, true, "the reply marks that it reaches back too far");
  assert.match(String(period.note), /only the part of this period from then/i);
});

test("the first day of trading is itself allowed", async () => {
  const result = await runTool(
    { name: "revenue_summary", args: { start: "2026-11-11", end: "2026-11-12" } },
    { supabase: fakeClient(), now: () => NOW },
  );
  assert.equal(result.data_available, true, "11 November 2026 is inside the shop's life");
});

test("the floor is Lagos midnight, not UTC midnight", async () => {
  // 2026-11-11 00:00 in Lagos is 2026-11-10 23:00 UTC. A UTC-based floor would wrongly
  // consider the first hour of trading to be before the shop existed.
  assert.equal(shopStartInstant().toISOString(), "2026-11-10T23:00:00.000Z");
  assert.equal(endsBeforeShopStart(new Date("2026-11-10T23:00:00Z")), false);
  assert.equal(endsBeforeShopStart(new Date("2026-11-10T22:59:59Z")), true);
});

test("the allowed tool set is honoured, not silently replaced", async () => {
  const { converse, CHAT_TOOLS } = await import("../src/lib/server/zenitsu/conversation");
  const seen: string[] = [];
  const adapter = {
    id: "nvidia" as const,
    keyEnv: "NVIDIA_API_KEY",
    call: async (input: { messages: Array<{ role: string; content: string }> }) => {
      seen.push(input.messages[0].content);
      return { ok: true as const, text: "Understood, sir.", finishReason: "stop" };
    },
  };

  await converse({
    supabase: fakeClient(),
    message: "Hello",
    allowed: new Set(["low_stock_products" as const]),
    gateway: {
      env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
      adapters: { nvidia: adapter },
      sink: { record: () => undefined, countToday: () => 0 },
    },
    now: () => NOW,
  });

  const system = seen[0] ?? "";
  assert.match(system, /low_stock_products/, "the permitted tool is offered");
  assert.doesNotMatch(system, /revenue_summary/, "a tool outside the set is not offered");
  assert.ok(CHAT_TOOLS.has("revenue_summary"), "chat's own set still contains it");
});
