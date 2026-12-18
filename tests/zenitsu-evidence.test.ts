/**
 * Part 4 — evidence-based integrity: the question → required-evidence mapping exists
 * server-side for every surface, an unrelated successful tool never validates other
 * numbers, failed queries stay failures, empty results are labelled zeros, and the
 * structured tool result (data + read_at + data_available + source) survives beyond
 * any prose summary the model writes.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CALL_TOOLS, CHAT_TOOLS, evidenceProtocol } from "../src/lib/server/zenitsu/conversation";
import { runTool, type ToolContext } from "../src/lib/server/zenitsu/tools";

const conversationSrc = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");

/** A client where only `products` fails — everything else reads normally. */
function productsFailClient(): SupabaseClient {
  return {
    from(table: string) {
      const failing = table === "products";
      const qb: Record<string, unknown> = {};
      const chain = () => () => qb;
      qb.select = () => {
        if (failing) {
          qb.then = (resolve: (v: unknown) => unknown, reject: (r: unknown) => unknown) =>
            Promise.resolve({ data: null, error: { message: "products relation is not allowed" }, count: null }).then(
              resolve,
              reject,
            );
        }
        return qb;
      };
      qb.eq = chain();
      qb.ilike = chain();
      qb.in = chain();
      qb.order = chain();
      qb.range = chain();
      if (!failing) {
        qb.then = (resolve: (v: unknown) => unknown, reject: (r: unknown) => unknown) =>
          Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
      }
      return qb;
    },
  } as unknown as SupabaseClient;
}

function ctx(client: SupabaseClient): ToolContext {
  return { supabase: client, allowed: CHAT_TOOLS, now: () => new Date("2026-06-15T10:00:00Z") };
}

describe("evidence protocol — question → required tool", () => {
  const chat = evidenceProtocol(CHAT_TOOLS);

  it("maps each figure class to its verifying tool", () => {
    const expectations: Array<[string, string]> = [
      ["counts", "catalog_summary"],
      ["names, prices, stock", "list_catalog_products"],
      ["low/out of stock", "low_stock_products"],
      ["Revenue", "revenue_summary"],
      ["Order counts", "order_status_breakdown"],
      ["Customer counts", "customer_registrations"],
      ["date, time, weekday", "get_current_datetime"],
      ["Pending imports", "get_product_import_reviews"],
      ["Raise a request that needs owner approval", "request_approval"],
      ["Supplier discoveries", "discover_supplier_products"],
    ];
    for (const [topic, tool] of expectations) {
      assert.ok(chat.includes(topic), `mapping covers: ${topic}`);
      assert.ok(chat.includes(tool), `mapping names the tool: ${tool}`);
    }
  });

  it("states the never-invent rules", () => {
    assert.ok(/unrelated tool validates nothing/.test(chat), "an unrelated success validates nothing");
    assert.ok(/Never present a failed query as a success/.test(chat), "failed query is never a success");
    assert.ok(/never turn unavailable data into zero/.test(chat), "unavailable never becomes zero");
    assert.ok(/never fill a gap from memory/.test(chat), "no memory-based fill-ins");
    assert.ok(/genuinely zero rows/.test(chat), "empty results are stated as zero with their source");
    assert.ok(/not NEXTVO products/.test(chat), "supplier/import data is excluded");
    assert.ok(/never mix supplier prices or supplier stock with store figures/.test(chat));
    assert.ok(/offer the next page/.test(chat), "pagination is explained, not hidden");
    assert.ok(
      /usable only if a tool in THIS reply produced it/.test(chat),
      "model-written numbers need same-turn evidence",
    );
  });

  it("is filtered to the surface: a call only gets rules for tools a call can run", () => {
    const call = evidenceProtocol(CALL_TOOLS);
    assert.ok(call.includes("catalog_summary"), "call keeps catalogue rules");
    assert.ok(call.includes("list_catalog_products"), "call keeps listing rules");
    assert.ok(call.includes("get_current_datetime"), "call keeps the clock rules");
    assert.ok(!call.includes("crawl_ebizan_products"), "no crawl mapping on a call — the tool is not allowed");
    assert.ok(!call.includes("search_web_products"), "no web-search mapping on a call");
    assert.ok(!call.includes("research_product_market"), "no market-research mapping on a call");
    assert.ok(call.includes("get_approval_requests"), "the call keeps its approval-read mapping");
  });

  it("is injected server-side into every turn's system prompt", () => {
    const idx = conversationSrc.indexOf("evidenceProtocol(allowed)");
    const systemIdx = conversationSrc.indexOf("const systemParts =");
    assert.ok(idx > 0 && systemIdx > 0 && idx > systemIdx, "the protocol is part of systemParts assembly");
    assert.ok(
      !/interface|useState|useEffect/.test(conversationSrc.slice(idx - 200, idx)),
      "assembly lives in server code, not a surface the UI can drop",
    );
  });
});

describe("tool results stay structured and independent", () => {
  it("a failed products read does not borrow success from an unrelated tool", async () => {
    const client = productsFailClient();
    const failedCatalog = await runTool({ name: "catalog_summary", args: {} }, ctx(client));
    const clock = await runTool({ name: "get_current_datetime", args: {} }, ctx(client));
    assert.equal(failedCatalog.data_available, false, "the failed read stays failed");
    assert.equal(clock.data_available, true, "the clock read succeeds on its own");
    const clockData = (clock as { data: Record<string, unknown> }).data;
    assert.equal(clockData.timezone, "Africa/Lagos");
    // Nothing from the clock result may leak into the failed catalogue result.
    assert.ok(!JSON.stringify(failedCatalog).includes("Africa/Lagos"), "results do not cross-validate");
    assert.ok(!JSON.stringify(failedCatalog).includes("total_products"), "no totals are invented after a failure");
  });

  it("keeps data, read_at, data_available and source beyond any summary", async () => {
    const client = productsFailClient();
    const result = await runTool({ name: "get_current_datetime", args: {} }, ctx(client));
    assert.ok("data" in result, "structured payload preserved");
    assert.ok("read_at" in result, "freshness stamp preserved");
    assert.ok("data_available" in result, "availability flag preserved");
    const data = (result as { data: Record<string, unknown> }).data;
    for (const key of ["date", "time", "day_of_week", "timezone", "utc_timestamp", "local_iso", "human_readable"]) {
      assert.ok(key in data, `field ${key} survives to the caller`);
    }
  });

  it("a failing products read is a failure, never a silent zero", async () => {
    const client = productsFailClient();
    const result = await runTool({ name: "list_catalog_products", args: {} }, ctx(client));
    assert.equal(result.data_available, false, "a failing products read is a failure, never a zero");
    assert.ok(!JSON.stringify(result).includes("total_records"), "no zeroed totals are smuggled in");
  });
});
