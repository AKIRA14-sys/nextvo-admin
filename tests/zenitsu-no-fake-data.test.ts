/**
 * Zenitsu must not invent the shop's numbers.
 *
 * The failure these tests exist for: asked how business was doing, the assistant replied
 * with a confident ₦1.4 million across nine orders. The shop had no orders at all and 18
 * products. Every figure was made up, and the turn was reported as a success with "Live
 * data" attached, so the owner had no way to tell it apart from a real reading.
 *
 * A model cannot be trusted to follow a prompt. What is enforced here is the surrounding
 * machinery: a business question answered without a tool never reaches the owner as an
 * answer, and the "data available" flag is only set by a tool that actually read figures.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { converse, runZenitsuTurn } from "../src/lib/server/zenitsu/conversation";

const NOW = new Date("2026-12-05T14:00:00Z"); // 15:00 in Lagos

/**
 * A scripted model, matching the adapter contract the gateway expects.
 *
 * Each round yields the next reply; the last one repeats, so a model that never stops
 * asking for tools still terminates on the round ceiling.
 */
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

const SUPABASE = {
  auth: { getUser: async () => ({ data: { user: { id: "u1", email: "owner@example.com" } } }) },
  from: () => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    insert: async () => ({ error: null }),
    update: () => ({ eq: async () => ({ error: null }) }),
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

test("a business question answered with no tool call is refused, not passed through", async () => {
  const script = gatewayScript(["Business is booming, sir. You made ₦1.4 million across nine orders today."]);

  const result = await converse({
    supabase: SUPABASE,
    message: "How much did we make today?",
    gateway: gatewayFor(script),
    now: () => NOW,
  });

  assert.equal(result.ok, false, "a fabricated figure must not be returned as a success");
  const text = JSON.stringify(result);
  assert.ok(!text.includes("1.4 million"), "the invented figure must not reach the owner");
  assert.ok(!text.includes("nine orders"), "the invented order count must not reach the owner");
});

test("a refusal names the problem in plain words", async () => {
  const script = gatewayScript(["You made ₦1,402,000 today."]);
  const result = await converse({
    supabase: SUPABASE,
    message: "how did today go",
    gateway: gatewayFor(script),
    now: () => NOW,
  });

  assert.equal(result.ok, false);
  const message = (result as { message?: string }).message ?? "";
  assert.match(message, /could not read/i, "the owner is told the figures could not be read");
  assert.match(message, /not guess/i, "and that nothing was guessed");
});

test("an ordinary question with no tool call still answers normally", async () => {
  const script = gatewayScript(["Hello sir. How can I help?"]);
  const result = await converse({
    supabase: SUPABASE,
    message: "Hello Zenitsu",
    gateway: gatewayFor(script),
    now: () => NOW,
  });

  assert.equal(result.ok, true, "a greeting needs no data and must not be refused");
});

test("dataAvailable is false when no business tool ran", async () => {
  const script = gatewayScript(["Hello sir. How can I help?"]);
  // runZenitsuTurn is the layer the chat route calls, and the one that reports
  // dataAvailable to the browser. converse() does not expose the flag at all.
  const result = await runZenitsuTurn({
    supabase: SUPABASE,
    message: "Who are you?",
    gateway: gatewayFor(script),
    now: () => NOW,
  });

  assert.equal(result.dataAvailable, false, "no tool ran, so there is no data to speak of");
});

test("dataAvailable is false when the only tool was an approval request", async () => {
  const script = gatewayScript([
    '<tool>{"name":"request_approval","args":{"summary":"Restock 20 units"}}</tool>',
    "I have prepared a request for you, sir.",
  ]);

  const result = await runZenitsuTurn({
    supabase: {
      ...SUPABASE,
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
        insert: () => ({ select: () => ({ single: async () => ({ data: { id: "a1" }, error: null }) }) }),
        update: () => ({ eq: async () => ({ error: null }) }),
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    message: "Please order more stock",
    gateway: gatewayFor(script),
    now: () => NOW,
  });

  assert.equal(
    result.dataAvailable,
    false,
    "asking for approval reads no figures, so it cannot be reported as live data",
  );
});
