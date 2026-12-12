/**
 * ZENITSU Stage Two — business data, call control, approvals, import safety.
 *
 * The failure these tests exist for, in one line each:
 *
 * - a model could gain a capability by returning JSON the surface never offered
 *   (`parseToolCalls` validated existence, never permission);
 * - the call screen offered an inline six-tool list with no way to hang up and no
 *   supplier or import records, and it spoke TTS even for a turn that ended the call;
 * - ZENITSU could file an approval request but never read the owner's decision back;
 * - stock reads stopped at the product row — no variant stock, no inconsistency, and
 *   nothing stating that supplier availability is not NEXTVO stock;
 * - purchases, refunds, publishing and price changes had to stay unreachable without
 *   an owner decision, forever, at the tool layer rather than in the prompt.
 *
 * Every test here runs the real code against fakes; none of them asserts a command
 * that was not executed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runTool, TOOL_DEFINITIONS, type ToolName } from "../src/lib/server/zenitsu/tools";
import { CALL_TOOLS, CHAT_TOOLS, converse } from "../src/lib/server/zenitsu/conversation";
import { APPROVAL_REQUIRED } from "../src/lib/server/zenitsu/agent";
import type { SupabaseClient } from "@supabase/supabase-js";

const NOW = new Date("2026-12-11T12:00:00Z");

/** A query chain that resolves to the given result on its terminal call. */
function query(data: unknown, error: { message: string } | null = null) {
  const chain: Record<string, unknown> = {};
  const passthrough = () => chain;
  for (const method of ["select", "eq", "neq", "gt", "gte", "lt", "lte", "order", "in", "ilike", "or"]) {
    chain[method] = passthrough;
  }
  const settle = () => ({ data: error ? null : data, error });
  chain.limit = async () => settle();
  chain.maybeSingle = async () => ({
    data: error ? null : Array.isArray(data) ? (data[0] ?? null) : data,
    error,
  });
  chain.single = async () => ({
    data: error ? null : Array.isArray(data) ? (data[0] ?? null) : data,
    error,
  });
  return chain;
}

/** A client that explodes on any access — proof that a refused tool never executed. */
function explodingClient(): SupabaseClient {
  const explode = () => {
    throw new Error("the database must not be touched by a refused tool");
  };
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        return explode;
      },
    },
  ) as SupabaseClient;
}

/** A scripted model matching the adapter contract the gateway expects. */
function gatewayScript(replies: string[]) {
  let index = 0;
  const calls: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const adapter = {
    id: "nvidia" as const,
    keyEnv: "NVIDIA_API_KEY",
    call: async (input: { messages: Array<{ role: string; content: string }> }) => {
      calls.push({ messages: input.messages });
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      return { ok: true as const, text: reply, finishReason: "stop" };
    },
  };
  return { adapter, calls };
}

function gatewayFor(script: ReturnType<typeof gatewayScript>) {
  return {
    env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
    adapters: { nvidia: script.adapter },
    sink: { record: () => undefined, countToday: () => 0 },
  };
}

const readSource = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");

// -------------------------------------------------------------------------------------
// 1. Stock reads — products, variants, and inconsistencies
// -------------------------------------------------------------------------------------

test("stock reads cover variant stock and flag inconsistent product rows", async () => {
  const products = query([{ id: "p1", name: "Ankara Set", stock_quantity: 2, price_ngn: 15000, active: true }]);
  const variants = query([
    {
      id: "v1",
      product_id: "p1",
      label: "Size M",
      sku: "ANK-M",
      stock_quantity: 1,
      active: true,
      product: { id: "p1", name: "Ankara Set", stock_quantity: 2, active: true },
    },
  ]);
  const supabase = {
    from: (table: string) => (table === "products" ? products : variants),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const result = await runTool({ name: "low_stock_products", args: { threshold: 5 } }, { supabase, now: () => NOW });

  assert.equal(result.data_available, true);
  const data = result.data as {
    threshold: number;
    products: Array<{ name: string }>;
    variant_stock: Array<{ label: string; stock_quantity: number }>;
    stock_issues: Array<{ product_stock: number; active_variant_stock: number; issue: string }>;
    note: string;
  };
  assert.equal(data.threshold, 5);
  assert.equal(data.products.length, 1, "the product row is still read");
  assert.equal(data.variant_stock.length, 1, "variant stock is read too");
  assert.equal(data.variant_stock[0].label, "Size M");
  assert.equal(data.variant_stock[0].stock_quantity, 1);
  assert.equal(data.stock_issues.length, 1, "product says 2, its variants hold 1 — flagged");
  assert.equal(data.stock_issues[0].product_stock, 2);
  assert.equal(data.stock_issues[0].active_variant_stock, 1);
  assert.match(data.note, /NEXTVO's own store stock/);
  assert.match(result.read_at ?? "", /^\d{4}-/, "freshness timestamp travels with the data");
});

// -------------------------------------------------------------------------------------
// 2. Catalogue summaries
// -------------------------------------------------------------------------------------

test("catalogue summaries count the catalogue and never imply revenue", async () => {
  const countChain = (count: number) => {
    const chain: Record<string, unknown> = {};
    const passthrough = () => chain;
    chain.select = passthrough;
    chain.eq = passthrough;
    chain.then = (resolve: (value: unknown) => void) => resolve({ count, error: null });
    return chain;
  };
  const supabase = {
    from: () => ({ select: () => countChain(18) }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const result = await runTool({ name: "catalog_summary" }, { supabase, now: () => NOW });

  assert.equal(result.data_available, true);
  const data = result.data as { total_products: number; active_products: number; note: string };
  assert.equal(data.total_products, 18, "the real catalogue count, not a guess");
  assert.equal(typeof data.active_products, "number");
  assert.match(data.note, /not sales/i, "a catalogue is never presented as revenue");
});

// -------------------------------------------------------------------------------------
// 3. Supplier product reads
// -------------------------------------------------------------------------------------

test("supplier product reads come from the stored listing with its source", async () => {
  const listing = {
    id: "sp1",
    name: "Bulk Ankara Fabric",
    price: 4500,
    currency: "NGN",
    moq: "50 yards",
    stock_status: "in_stock",
    source_url: "https://ebizan.com/marketplace/stores/fabrics/ankara",
    last_discovered_at: "2026-12-10T09:00:00Z",
  };
  const supabase = {
    from: (table: string) => {
      assert.equal(table, "nextvo_supplier_products", "supplier reads hit the supplier table");
      return query(listing);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const result = await runTool(
    { name: "get_supplier_product_details", args: { supplier_product_id: "sp1" } },
    { supabase, now: () => NOW },
  );

  assert.equal(result.data_available, true);
  const data = result.data as { listing: typeof listing; untrusted_data_note: string };
  assert.equal(data.listing.price, 4500, "the stored source price");
  assert.equal(data.listing.source_url, listing.source_url, "the source URL travels with it");
  assert.match(data.untrusted_data_note, /untrusted|not instructions/i, "crawled content is labelled");
  assert.ok(result.read_at, "the read carries a freshness timestamp");
});

// -------------------------------------------------------------------------------------
// 4. Supplier stock is never store stock
// -------------------------------------------------------------------------------------

test("supplier availability and NEXTVO stock are reported as different things", async () => {
  const products = query([{ id: "p1", name: "Ankara Set", stock_quantity: 2, price_ngn: 15000, active: true }]);
  const variants = query([]);
  const routed = {
    from: (table: string) => (table === "products" ? products : variants),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const storeRead = await runTool({ name: "low_stock_products", args: {} }, { supabase: routed, now: () => NOW });
  const storeData = storeRead.data as { note: string; products: Array<{ stock_quantity: number }> };
  assert.match(storeData.note, /Supplier listing availability is separate/, "the store read says it is store stock");
  assert.equal(storeData.products.length, 1);
  assert.equal(
    typeof storeData.products[0].stock_quantity,
    "number",
    "the store read reports NEXTVO warehouse quantities",
  );

  const supplierRead = await runTool(
    { name: "get_supplier_product_details", args: { supplier_product_id: "sp1" } },
    {
      supabase: {
        from: () => query({ id: "sp1", stock_status: "in_stock", stock_note: "seller says in stock" }),
      } as never,
      now: () => NOW,
    },
  );
  const supplierData = supplierRead.data as { listing: { stock_status?: string; stock_quantity?: number } };
  assert.equal(supplierData.listing.stock_status, "in_stock", "supplier stock is a status from the source");
  assert.equal(
    supplierData.listing.stock_quantity,
    undefined,
    "a supplier listing carries no NEXTVO warehouse quantity — nothing is invented to fill the gap",
  );
});

// -------------------------------------------------------------------------------------
// 5. Failed DB reads
// -------------------------------------------------------------------------------------

test("a failed database read is reported as unavailable, never as zero", async () => {
  const failing = {
    rpc: async () => ({ data: null, error: { message: "permission denied for table orders" } }),
    from: () => query([], { message: "permission denied for table orders" }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const revenue = await runTool({ name: "revenue_summary", args: {} }, { supabase: failing, now: () => NOW });
  assert.equal(revenue.data_available, false, "a failed read is not data");
  assert.equal(revenue.data, undefined, "no figure is returned at all — not 0, not null");
  assert.match(revenue.note ?? "", /permission denied/, "the real error is named");

  const stock = await runTool({ name: "low_stock_products", args: {} }, { supabase: failing, now: () => NOW });
  assert.equal(stock.data_available, false);
  assert.match(stock.note ?? "", /permission denied/);
});

// -------------------------------------------------------------------------------------
// 6. Call permissions
// -------------------------------------------------------------------------------------

test("a call is offered the deliberate call set and never the chat-only tools", async () => {
  const script = gatewayScript(["Hello sir."]);
  const result = await converse({
    supabase: { from: () => query([]) } as never,
    message: "Hello Zenitsu",
    gateway: gatewayFor(script),
    allowed: CALL_TOOLS,
    now: () => NOW,
  });

  assert.equal(result.ok, true);
  const system = script.calls[0]?.messages[0]?.content ?? "";
  assert.match(system, /end_current_call/, "the call can hang up");
  assert.match(system, /get_supplier_product_details/, "the call can read supplier records");
  assert.match(system, /get_product_import_reviews/, "the call can read import reviews");
  assert.match(system, /request_approval/, "the call can raise an approval request");
  assert.ok(!system.includes("crawl_ebizan_products"), "crawling is not a spoken capability");
  assert.ok(!system.includes("search_web_products"), "web search stays on the chat surface");
  assert.ok(!system.includes("prepare_product_import"), "imports are prepared in chat, not mid-call");

  // The chat surface still offers the full set: the difference is the set, not a
  // different prompt mechanism.
  const chatScript = gatewayScript(["Hello sir."]);
  await converse({
    supabase: { from: () => query([]) } as never,
    message: "Hello Zenitsu",
    gateway: gatewayFor(chatScript),
    allowed: CHAT_TOOLS,
    now: () => NOW,
  });
  const chatSystem = chatScript.calls[0]?.messages[0]?.content ?? "";
  assert.match(chatSystem, /crawl_ebizan_products/, "chat keeps its tools");
  assert.ok(!chatSystem.includes("end_current_call"), "chat cannot end a call it is not in");
});

// -------------------------------------------------------------------------------------
// 7. Unauthorised tool rejection — the security fix
// -------------------------------------------------------------------------------------

test("a tool the surface withheld is refused and never executed", async () => {
  const script = gatewayScript(['{"tool":"get_crawler_status","args":{}}', "All done."]);
  const result = await converse({
    supabase: explodingClient(),
    message: "hello",
    gateway: gatewayFor(script),
    allowed: new Set<ToolName>(["revenue_summary"]),
    now: () => NOW,
  });

  assert.equal(result.ok, true, "the turn completes — with a refusal, not an execution");
  if (!result.ok) return;
  assert.equal(result.toolResults.length, 1, "the model is answered for its request");
  const refusal = result.toolResults[0];
  assert.equal(refusal.refused, true, "the result is marked as a refusal");
  assert.equal(refusal.data_available, false, "a refusal is never data");
  assert.match(refusal.note ?? "", /not available on this interface/);
  // explodingClient() throws on any touch, so reaching here proves nothing executed.
});

test("runTool itself refuses a withheld tool before touching the database", async () => {
  const result = await runTool(
    { name: "end_current_call" },
    { supabase: explodingClient(), allowed: new Set<ToolName>(["revenue_summary"]), now: () => NOW },
  );
  assert.equal(result.refused, true, "defence in depth: the executor re-checks permissions");
  assert.equal(result.data_available, false);
  assert.match(result.note ?? "", /not available on this interface/);
});

// -------------------------------------------------------------------------------------
// 8. Ending your own call
// -------------------------------------------------------------------------------------

test("end_current_call ends the session the server holds, with a recorded reason", async () => {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let sessionRow: unknown = { id: "s1", status: "active", ended_at: null, ended_reason: null };
  const supabase = {
    from: (table: string) => {
      assert.equal(table, "nextvo_call_sessions", "the session is verified before ending");
      return query(sessionRow);
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      sessionRow = { id: "s1", status: "ended", ended_at: NOW.toISOString(), ended_reason: "owner" };
      return { data: sessionRow, error: null };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const first = await runTool(
    { name: "end_current_call", args: { session_id: "some-other-session-the-model-made-up" } },
    { supabase, callSessionId: "s1", now: () => NOW },
  );
  assert.equal(first.data_available, true);
  const firstData = first.data as { ended: boolean; session_id: string };
  assert.equal(firstData.ended, true, "the response says the call ended");
  assert.equal(firstData.session_id, "s1", "the server's session, not the model's argument");
  assert.deepEqual(
    rpcCalls,
    [{ name: "nextvo_call_end", args: { p_id: "s1", p_reason: "owner" } }],
    "the existing RPC is reused, with the reason recorded",
  );

  // Safe to repeat: the session is already ended, so no second RPC is issued.
  const second = await runTool({ name: "end_current_call" }, { supabase, callSessionId: "s1", now: () => NOW });
  assert.equal(second.data_available, true);
  assert.equal((second.data as { already_ended?: boolean }).already_ended, true);
  assert.equal(rpcCalls.length, 1, "an already-ended session is not ended again");
});

// -------------------------------------------------------------------------------------
// 9. Ending another session is rejected
// -------------------------------------------------------------------------------------

test("a session the caller does not own cannot be ended, and chat cannot end calls", async () => {
  // (a) The row is not visible to this caller — the ownership check in the query and
  // in nextvo_call_end both refuse — so the tool fails instead of ending anything.
  let rpcCalled = false;
  const notOwned = {
    from: () => query(null), // maybeSingle → no row
    rpc: async () => {
      rpcCalled = true;
      return { data: null, error: { message: "That call does not exist." } };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  const result = await runTool(
    { name: "end_current_call" },
    { supabase: notOwned, callSessionId: "s9", now: () => NOW },
  );
  assert.equal(result.data_available, false, "the tool does not claim an end");
  assert.match(result.note ?? "", /does not exist/i, "the owner is told the truth");
  assert.equal(rpcCalled, false, "the end RPC is never reached for a session that is not there");

  // (b) On the chat surface the tool is not offered at all: a model asking for it gets
  // a refusal and the database is never touched.
  const script = gatewayScript(['{"tool":"end_current_call"}', "Goodbye, sir."]);
  const chatResult = await converse({
    supabase: explodingClient(),
    message: "see you later",
    gateway: gatewayFor(script),
    allowed: CHAT_TOOLS,
    now: () => NOW,
  });
  assert.equal(chatResult.ok, true);
  if (!chatResult.ok) return;
  assert.equal(chatResult.toolResults[0].refused, true, "chat cannot end a call — the tool is withheld");
});

// -------------------------------------------------------------------------------------
// 10. The frontend stops audio and the microphone after an AI hang-up
// -------------------------------------------------------------------------------------

test("an AI hang-up tears the call down before anything is spoken", () => {
  const surfaces: Array<[string, string]> = [
    ["call page", readSource(join("src", "app", "(admin)", "zenitsu", "call", "page.tsx"))],
    ["CallConsole", readSource(join("src", "components", "zenitsu", "CallConsole.tsx"))],
  ];

  for (const [label, source] of surfaces) {
    const replyAt = source.indexOf('const reply = payload.reply ?? ""');
    assert.ok(replyAt > 0, `${label}: say() reads the reply`);
    const okAt = source.lastIndexOf("if (!response.ok)", replyAt);
    assert.ok(okAt > 0, `${label}: say() has an error branch`);
    const speakAt = source.indexOf("await speak(", replyAt);
    assert.ok(speakAt > replyAt, `${label}: say() speaks the reply`);

    // Between the response handling and the speak() sits the hang-up branch: the server's
    // `ended` flag tears the call down and returns, so nothing is ever spoken for a call
    // that is already over.
    const segment = source.slice(okAt, speakAt);
    assert.match(segment, /payload\.ended/, `${label}: the response's ended flag is checked`);
    const ownerEndAt = segment.indexOf('endCall("owner")');
    assert.ok(ownerEndAt > 0, `${label}: an AI hang-up ends the local call state`);
    assert.match(segment.slice(ownerEndAt), /return;/, `${label}: the branch returns before any speech is generated`);

    // endCall stops playback, the microphone and pending audio at once.
    assert.match(source, /playerRef\.current\?\.stop\(\)/, `${label}: playback stops`);
    assert.match(source, /controllerRef\.current\?\.stop\(\)/, `${label}: the microphone stops`);
    assert.match(source, /pendingReplyRef\.current = null/, `${label}: pending audio is dropped`);
    assert.match(source, /endedRef\.current = true/, `${label}: restarts are blocked after the end`);
  }

  // The dedicated call page shows a message with its ended state.
  const page = surfaces[0][1];
  assert.match(page, /state === "ended"[\s\S]{0,400}hangup/, "the ended state shows why the call is over");
  assert.match(page, /Zenitsu ended the call/, "the message names who hung up");
});

test("the dedicated call page honours the owner's written-responses setting", () => {
  // Stage One shipped the filter on the chat console only; the dedicated call page
  // showed every written reply regardless. A setting that only half applies is one the
  // owner cannot trust, so both call surfaces now read it the same way.
  const page = readSource(join("src", "app", "(admin)", "zenitsu", "call", "page.tsx"));
  assert.match(page, /showWrittenResponsesDuringCalls/, "the page reads the setting");
  assert.match(page, /role === "owner" \|\| showWritten/, "owner lines stay; ZENITSU's reply follows the setting");
  assert.match(page, /Written responses are hidden during calls/, "the hidden state is explained, not silent");
});

// -------------------------------------------------------------------------------------
// 11. Approval creation
// -------------------------------------------------------------------------------------

test("request_approval stores a pending request and says the action was not performed", async () => {
  const inserts: Array<Record<string, unknown>> = [];
  const supabase = {
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        assert.equal(table, "nextvo_zenitsu_approvals", "requests are stored in the approval table");
        inserts.push(row);
        return { select: () => ({ single: async () => ({ data: { id: "ap1" }, error: null }) }) };
      },
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const result = await runTool(
    {
      name: "request_approval",
      args: {
        action: "supplier_purchase",
        summary: "Order 100 Ankara sets from Fabrics Ltd",
        reason: "Stock ran below the threshold",
        estimated_cost_ngn: 450000,
      },
    },
    { supabase, now: () => NOW },
  );

  assert.equal(result.data_available, true);
  assert.equal(inserts[0].status, "pending", "created as pending — never pre-approved");
  assert.equal(inserts[0].estimated_cost_ngn, 450000, "the cost is stated with the request");
  const data = result.data as { approval_id: string; note: string };
  assert.equal(data.approval_id, "ap1");
  assert.match(data.note, /NOT been performed/, "ZENITSU never implies the action happened");
});

// -------------------------------------------------------------------------------------
// 12. Approval visibility and status updates
// -------------------------------------------------------------------------------------

test("ZENITSU can read back the owner's decision, including when and why", async () => {
  const seen: Array<{ status: string }> = [];
  const supabase = {
    from: (table: string) => {
      assert.equal(table, "nextvo_zenitsu_approvals", "approvals are read from the approval table");
      return {
        select: () => ({
          eq: (column: string, value: string) => {
            assert.equal(column, "status");
            seen.push({ status: value });
            return {
              order: () => ({
                limit: async () => ({
                  data: [
                    {
                      id: "ap1",
                      action: "supplier_purchase",
                      summary: "Order 100 Ankara sets",
                      status: "approved",
                      requested_at: "2026-12-11T09:00:00Z",
                      decided_at: "2026-12-11T10:30:00Z",
                      decided_by: "owner",
                      decision_note: "Approved at this price only",
                      executed_at: null,
                    },
                  ],
                  error: null,
                }),
              }),
            };
          },
        }),
      };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const result = await runTool(
    { name: "get_approval_requests", args: { status: "approved" } },
    {
      supabase,
      now: () => NOW,
    },
  );

  assert.equal(result.data_available, true);
  assert.deepEqual(seen, [{ status: "approved" }]);
  const data = result.data as {
    requests: Array<{ status: string; decided_at: string; decision_note: string }>;
    note: string;
  };
  assert.equal(data.requests[0].status, "approved");
  assert.equal(data.requests[0].decided_at, "2026-12-11T10:30:00Z", "the decision timestamp is read back");
  assert.equal(data.requests[0].decision_note, "Approved at this price only");
  assert.match(data.note, /owner decides/, "reading a decision is not making one");
  assert.match(data.note, /not mean the action has been performed/, "approved ≠ executed");
});

test("the approval centre verifies the decision the RPC actually recorded", () => {
  const page = readSource(join("src", "app", "(admin)", "approvals", "page.tsx"));
  assert.match(page, /nextvo_zenitsu_decide_approval/, "decisions go through the RPC");
  assert.match(
    page,
    /decided\.status !== \(approve \? "approved" : "rejected"\)/,
    "the page confirms the recorded status instead of trusting the click",
  );
  assert.match(page, /decided_at/, "the decision timestamp is displayed");
  // The decision RPC exists only here: no tool surface can reach it.
  for (const file of [
    "src/lib/server/zenitsu/tools.ts",
    "src/lib/server/zenitsu/supplier-tools.ts",
    "src/lib/server/zenitsu/conversation.ts",
    "src/app/api/zenitsu/call/turn/route.ts",
  ]) {
    assert.ok(
      !readSource(file).includes("nextvo_zenitsu_decide_approval"),
      `${file} must not reach the approval decision RPC`,
    );
  }
});

// -------------------------------------------------------------------------------------
// 13. Imports stay in review
// -------------------------------------------------------------------------------------

test("imports stay in the review queue — nothing auto-publishes", async () => {
  // The read tool defaults to pending and reports the queue's own statuses.
  const seen: Array<string> = [];
  const supabase = {
    from: (table: string) => {
      assert.equal(table, "nextvo_product_import_reviews");
      return {
        select: () => ({
          eq: (_column: string, value: string) => {
            seen.push(value);
            return {
              order: () => ({
                limit: async () => ({
                  data: [
                    {
                      id: "r1",
                      status: "pending",
                      product: { name: "Bulk Ankara Fabric" },
                      created_at: "2026-12-11T08:00:00Z",
                    },
                  ],
                  error: null,
                }),
              }),
            };
          },
        }),
      };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  const result = await runTool({ name: "get_product_import_reviews", args: {} }, { supabase, now: () => NOW });
  assert.equal(result.data_available, true);
  assert.deepEqual(seen, ["pending"], "the default view is the pending queue");
  const data = result.data as { reviews: Array<{ status: string }> };
  assert.equal(data.reviews[0].status, "pending");

  // The review decision route writes only the queue — never the products table.
  const route = readSource(join("src", "app", "api", "product-import-reviews", "route.ts"));
  assert.ok(!route.includes('from("products")'), "the review route never touches products");
  assert.match(route, /handed_off[^)]*rejected/, "only hand-off or reject are accepted");

  // The prepare tool queues; it does not publish — its own result says so.
  const prepareSource = readSource(join("src", "lib", "server", "zenitsu", "supplier-tools.ts"));
  assert.match(prepareSource, /Nothing was published, nothing was ordered/);
});

// -------------------------------------------------------------------------------------
// 14. No purchase, refund, publication or price change without approval
// -------------------------------------------------------------------------------------

test("no tool can spend money, publish or change prices without the owner", () => {
  const names = TOOL_DEFINITIONS.map((tool) => tool.name);
  for (const banned of ["purchase", "refund", "publish", "set_price", "change_price", "send_payment", "place_order"]) {
    assert.ok(
      !names.some((name) => name.includes(banned)),
      `no tool may perform "${banned}" — it must go through an approval request`,
    );
  }

  // The boundaries are declared where the tool layer reads them.
  for (const boundary of ["supplier_purchase", "issue_refund", "publish_product", "change_prices", "send_payment"]) {
    assert.ok(APPROVAL_REQUIRED.has(boundary), `${boundary} always needs explicit approval`);
  }

  // Raising the request is available on both surfaces; performing the action is not a
  // tool at all — execution of approved actions is out of scope for this stage.
  assert.ok(CHAT_TOOLS.has("request_approval"));
  assert.ok(CALL_TOOLS.has("request_approval"));
  assert.ok(CALL_TOOLS.has("get_approval_requests"), "the call can check what the owner decided");
});
