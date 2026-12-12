import assert from "node:assert/strict";
import test from "node:test";
import {
  APPROVAL_REQUIRED,
  APPROVAL_REQUIRED_ACTIONS,
  ROUTINE_ACTIONS,
  ZENITSU_SYSTEM_PROMPT,
} from "../src/lib/server/zenitsu/agent";
import {
  CHAT_TOOLS,
  converse,
  MAX_TOOL_ROUNDS,
  parseToolCall,
  toolProtocol,
} from "../src/lib/server/zenitsu/conversation";
import { describeTools, lagosDayRange, lagosDayStart, TOOL_DEFINITIONS } from "../src/lib/server/zenitsu/tools";

/**
 * The failures these tests exist to prevent are the expensive ones:
 *
 * - Zenitsu stating revenue that does not exist
 * - Zenitsu claiming it sent an email or placed an order
 * - Zenitsu being given a tool that can spend money
 * - a tool loop running unbounded
 */

// ---------------------------------------------------------------------------------------
// Permission model
// ---------------------------------------------------------------------------------------

test("no chat tool performs a money-moving or binding action", () => {
  // The guarantee is that these capabilities have no tool at all, not that they are refused.
  for (const action of APPROVAL_REQUIRED) {
    const tool = TOOL_DEFINITIONS.find((entry) => entry.name === action);
    assert.equal(tool, undefined, `${action} must not exist as a tool`);
  }
});

test("every approval-required action states a reason", () => {
  for (const entry of APPROVAL_REQUIRED_ACTIONS) {
    assert.ok(entry.reason.length > 10, `${entry.action} needs a real reason`);
  }
});

test("routine actions are all reversible and none appears in the approval list", () => {
  for (const action of ROUTINE_ACTIONS) {
    assert.equal(APPROVAL_REQUIRED.has(action), false, `${action} is routine, so it cannot need approval`);
  }
});

test("the only write-shaped tools record a request rather than acting", () => {
  // Three tools are write-shaped, and each writes a *record* or a session state, never
  // a business outcome: `request_approval` files a decision for the owner,
  // `prepare_product_import` queues a review candidate, and `end_current_call` (Stage
  // Two) ends the very session it is running inside — it touches nothing else. None
  // publishes a product, orders one, or moves money, which is what the original
  // single-tool assertion was really protecting.
  const writes = TOOL_DEFINITIONS.filter((tool) => tool.kind === "prepare");
  assert.deepEqual(
    writes.map((tool) => tool.name),
    ["request_approval", "end_current_call", "prepare_product_import"],
  );
  for (const tool of writes) {
    assert.ok(
      /owner|request|queue|review|hang up/i.test(tool.description),
      `${tool.name} must say whose decision it is`,
    );
  }
});

// ---------------------------------------------------------------------------------------
// Contract with the model
// ---------------------------------------------------------------------------------------

test("the system prompt forbids invented numbers and unconfirmed actions", () => {
  assert.match(ZENITSU_SYSTEM_PROMPT, /NEVER invent a number/);
  assert.match(ZENITSU_SYSTEM_PROMPT, /NEVER claim an action was completed/);
  assert.match(ZENITSU_SYSTEM_PROMPT, /You do not spend money/);
});

test("the prompt asks for the Jarvis register without overdoing it", () => {
  assert.match(ZENITSU_SYSTEM_PROMPT, /address the owner as "sir" in every reply/);

  // "when it reads naturally" was the old wording, and in practice it read as "never":
  // replies came back without the address at all. The owner asked for it explicitly, so
  // it is now required — and required *once*, because the other failure is a caricature.
  assert.doesNotMatch(ZENITSU_SYSTEM_PROMPT, /when it reads naturally/);
  assert.match(ZENITSU_SYSTEM_PROMPT, /[Nn]ever twice/);
});

test("the tool protocol lists only tools the agent may call", () => {
  const protocol = toolProtocol(CHAT_TOOLS);
  for (const tool of TOOL_DEFINITIONS) {
    if (CHAT_TOOLS.has(tool.name)) assert.ok(protocol.includes(tool.name), `${tool.name} should be offered`);
  }
  // A restricted set must not leak a tool that was withheld.
  const restricted = toolProtocol(new Set(["revenue_summary"]));
  assert.ok(restricted.includes("revenue_summary"));
  assert.ok(!restricted.includes("low_stock_products"));
});

test("describeTools produces nothing for an empty permission set", () => {
  assert.equal(describeTools(new Set()), "");
});

// ---------------------------------------------------------------------------------------
// Tool-call parsing
// ---------------------------------------------------------------------------------------

test("a fenced JSON tool call is recognised", () => {
  const call = parseToolCall('```json\n{"tool":"revenue_summary","args":{}}\n```');
  assert.deepEqual(call, { name: "revenue_summary", args: {} });
});

test("a bare JSON tool call is recognised", () => {
  assert.deepEqual(parseToolCall('{"tool":"low_stock_products","args":{"threshold":3}}'), {
    name: "low_stock_products",
    args: { threshold: 3 },
  });
});

test("a nested tool_call shape is recognised", () => {
  const call = parseToolCall('{"tool_call":{"name":"top_products","arguments":{"limit":5}}}');
  assert.deepEqual(call, { name: "top_products", args: { limit: 5 } });
});

test("plain prose that mentions a tool is not treated as a call", () => {
  assert.equal(parseToolCall("I checked revenue_summary and it looks fine."), null);
});

test("an unknown tool name is rejected rather than dispatched", () => {
  assert.equal(parseToolCall('{"tool":"delete_everything"}'), null);
});

test("a JSON answer without a tool key is a final answer, not a call", () => {
  assert.equal(parseToolCall('{"answer":"Revenue was 50000 NGN"}'), null);
});

// ---------------------------------------------------------------------------------------
// Conversation loop
// ---------------------------------------------------------------------------------------

/** A scripted model: each call returns the next reply, then a final answer. */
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

const fakeSupabase = {} as never;

function gatewayFor(script: ReturnType<typeof gatewayScript>) {
  return {
    env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
    adapters: { nvidia: script.adapter },
    sink: { record: () => undefined, countToday: () => 0 },
  };
}

test("a plain answer needs one round and no tools", async () => {
  const script = gatewayScript(["Good morning, sir. Nothing needs your attention."]);
  const result = await converse({
    supabase: fakeSupabase,
    message: "What needs my attention?",
    gateway: gatewayFor(script),
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.rounds, 1);
  assert.deepEqual(result.toolResults, []);
  assert.match(result.reply, /Good morning, sir/);
});

test("the loop stops at the ceiling instead of running forever", async () => {
  // A model that asks for a tool on every round and never answers.
  const script = gatewayScript(['{"tool":"low_stock_products","args":{}}']);
  const result = await converse({
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({ lte: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }),
        }),
      }),
    } as never,
    message: "Loop please",
    gateway: gatewayFor(script),
    maxRounds: 3,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "invalid_output");
  // Three rounds, three tool attempts, then it stopped.
  assert.equal(script.calls.length, 3);
  assert.match(result.message, /narrower question/);
});

test("a failed provider call ends the turn without inventing a reply", async () => {
  const failing = {
    id: "nvidia" as const,
    keyEnv: "NVIDIA_API_KEY",
    call: async () => ({ ok: false as const, status: 503, message: "down", retryable: true }),
  };
  const result = await converse({
    supabase: fakeSupabase,
    message: "Anything?",
    gateway: {
      env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
      adapters: { nvidia: failing },
      sink: { record: () => undefined, countToday: () => 0 },
      retriesPerModel: 0,
    },
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.message.includes("down") || result.failure === "all_unavailable", true);
});

test("history is trimmed so a long transcript cannot crowd out the instructions", async () => {
  const script = gatewayScript(["Done."]);
  const history = Array.from({ length: 30 }, (_, i) => ({
    role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
    content: `turn ${i}`,
  }));
  await converse({ supabase: fakeSupabase, message: "now", history, gateway: gatewayFor(script) });
  const sent = script.calls[0].messages;
  // system + at most 8 history turns + the new message.
  assert.ok(sent.length <= 10, `sent ${sent.length} messages`);
  assert.equal(sent[0].role, "system");
  assert.equal(sent[sent.length - 1].content, "now");
});

test("the tool result is handed back as JSON with its availability stated", async () => {
  const script = gatewayScript(['{"tool":"revenue_summary","args":{}}', "Final answer."]);
  // A supabase stub where every RPC fails, so the tool reports data_available false.
  const stub = {
    rpc: async () => ({ data: null, error: { message: "not permitted" } }),
    from: () => ({ select: () => ({ gte: () => ({ lt: async () => ({ data: [], error: null }) }) }) }),
  } as never;
  const result = await converse({ supabase: stub, message: "Revenue?", gateway: gatewayFor(script) });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].data_available, false);
  // The second model call must carry an instruction not to estimate.
  const secondCall = script.calls[1].messages;
  const toolTurn = secondCall[secondCall.length - 1];
  assert.match(toolTurn.content, /Do not estimate/);
});

// ---------------------------------------------------------------------------------------
// Time handling
// ---------------------------------------------------------------------------------------

test("the Lagos day boundary is computed, not assumed", () => {
  // 2026-12-06 00:30 Lagos = 2026-12-05 23:30 UTC. The day must start at local midnight.
  const start = lagosDayStart(new Date("2026-12-05T23:30:00Z"));
  assert.equal(start.toISOString(), "2026-12-05T23:00:00.000Z");
});

test("the day range is exactly 24 hours with no DST, since Lagos has none", () => {
  const { start, end } = lagosDayRange(new Date("2026-06-15T12:00:00Z"));
  assert.equal(end.getTime() - start.getTime(), 24 * 60 * 60 * 1000);
});

test("the tool loop ceiling is a small constant", () => {
  assert.ok(MAX_TOOL_ROUNDS <= 5);
});

// ---------------------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------------------

test("a failed usage insert never loses the owner's answer", async () => {
  const { supabaseSink } = await import("../src/lib/server/ai/usage");
  const sink = supabaseSink({
    from: () => ({
      insert: async () => ({ error: { message: "rls" } }),
      select: () => ({ eq: () => ({ eq: () => ({ gte: async () => ({ count: null, error: { message: "rls" } }) }) }) }),
    }),
  } as never);

  // Must not throw: the reply has already been generated at this point.
  await sink.record({
    agent: "zenitsu",
    task: "conversation",
    provider: "nvidia",
    model: "m",
    cost: "free",
    latencyMs: 10,
    ok: true,
    at: new Date().toISOString(),
  });
  assert.equal(sink.failures, 1);
});

test("an unreadable count falls back to the known floor, never to zero-by-default", async () => {
  const { supabaseSink } = await import("../src/lib/server/ai/usage");
  const sink = supabaseSink({
    from: () => ({
      insert: async () => ({ error: null }),
      select: () => ({
        eq: () => ({ eq: () => ({ gte: async () => ({ count: null, error: { message: "down" } }) }) }),
      }),
    }),
  } as never);

  // Three successful calls are recorded, then the count query fails.
  for (let i = 0; i < 3; i += 1) {
    await sink.record({
      agent: "zenitsu",
      task: "conversation",
      provider: "nvidia",
      model: "m",
      cost: "free",
      latencyMs: 5,
      ok: true,
      at: new Date().toISOString(),
    });
  }
  assert.equal(await sink.countToday("conversation"), 3);
});

test("formatLagos renders the store's local time, not UTC", async () => {
  const { formatLagos } = await import("../src/lib/lagos-time");
  // 09:30 UTC is 10:30 in Lagos.
  const text = formatLagos(new Date("2026-12-06T09:30:00Z"));
  assert.match(text, /10:30/);
  assert.match(text, /2026/);
});

test("top products is aggregated in SQL, not paged in JavaScript", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const stub = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcs.push({ name, args });
      return { data: [{ product_name: "KETECH Blender", units_sold: 12, gross_ngn: 540000 }], error: null };
    },
  } as never;

  const result = await runTool(
    { name: "top_products", args: {} },
    { supabase: stub, now: () => new Date("2026-12-06T09:00:00Z") },
  );

  assert.equal(result.data_available, true);
  assert.equal(rpcs[0].name, "nextvo_admin_top_products");
  // The limit must be passed down, so the database decides what "top" means.
  assert.equal(typeof rpcs[0].args.p_limit, "number");
  const data = result.data as { top: unknown[]; revenue_basis: string };
  assert.equal(data.top.length, 1);
  // Gross must be labelled gross: this figure is not verified revenue.
  assert.equal(data.revenue_basis, "gross");
});

test("an empty product ranking says it is a real zero", async () => {
  const { runTool } = await import("../src/lib/server/zenitsu/tools");
  const stub = { rpc: async () => ({ data: [], error: null }) } as never;
  const result = await runTool({ name: "top_products", args: {} }, { supabase: stub });
  assert.equal(result.data_available, true);
  const data = result.data as { note: string };
  assert.match(data.note, /real zero/);
});
