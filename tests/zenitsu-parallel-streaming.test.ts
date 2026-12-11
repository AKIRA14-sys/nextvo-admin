import assert from "node:assert/strict";
import test from "node:test";

import { converse } from "../src/lib/server/zenitsu/conversation";
import { ZENITSU_CHAT_TASK } from "../src/lib/server/zenitsu/agent";
import type { ToolName } from "../src/lib/server/zenitsu/tools";
import { generateStream } from "../src/lib/server/ai/gateway";
import { streamChatCompletions } from "../src/lib/server/ai/providers/openai-compatible";

/**
 * Measured evidence for the two Phase-11 changes: independent tools running in
 * parallel, and streamed replies arriving incrementally.
 *
 * Both tests are deterministic rather than stopwatch-based. Timing a busy CI machine
 * produces flaky numbers, so each test instead records *when things happened relative
 * to each other* — overlap for parallelism, ordering for streaming — which is the
 * property under test either way.
 */

type QueryRecord = { table: string; startedAt: number; endedAt: number };

/**
 * A Supabase stand-in whose queries take a fixed slice of real time and record their
 * own start and end. Everything the handlers call resolves to an empty, error-free
 * result: the tools are exercised for their *shape and timing*, not their SQL.
 */
function slowSupabase(delayMs: number, log: QueryRecord[]) {
  const makeBuilder = (table: string) => {
    const record: QueryRecord = { table, startedAt: 0, endedAt: 0 };
    const run = <T>(value: T): Promise<T> =>
      new Promise((resolve) => {
        record.startedAt = performance.now();
        setTimeout(() => {
          record.endedAt = performance.now();
          log.push(record);
          resolve(value);
        }, delayMs);
      });

    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    builder.select = chain;
    builder.order = chain;
    builder.limit = chain;
    builder.eq = chain;
    builder.or = chain;
    builder.in = chain;
    builder.maybeSingle = () => run({ data: null, error: null });
    builder.single = () => run({ data: null, error: null });
    builder.then = (onFulfilled: (value: unknown) => unknown, onRejected: (reason: unknown) => unknown) =>
      run({ data: [], error: null }).then(onFulfilled, onRejected);
    return builder;
  };

  return { from: (table: string) => makeBuilder(table) } as never;
}

const ENV = { NVIDIA_API_KEY: "test-key" } as unknown as NodeJS.ProcessEnv;

/** An OpenAI-shaped JSON reply, as the gateway's provider adapter expects. */
const jsonReply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

test("independent tool calls in one reply run at the same time, results in order", async () => {
  const log: QueryRecord[] = [];
  const supabase = slowSupabase(150, log);

  // Round one asks for two independent reads; round two is the prose answer.
  const replies = [
    '{"tools": [{"tool": "get_crawler_status"}, {"tool": "get_product_import_reviews"}]}',
    "Both the crawler and the review queue are healthy.",
  ];
  let round = 0;
  const fetchImpl = (async () => jsonReply(replies[Math.min(round++, replies.length - 1)])) as typeof fetch;

  const startedAt = performance.now();
  const result = await converse({
    supabase,
    message: "Status please",
    gateway: { env: ENV, fetchImpl },
    allowed: new Set<ToolName>(["get_crawler_status", "get_product_import_reviews"]),
  });
  const elapsed = performance.now() - startedAt;

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.reply, "Both the crawler and the review queue are healthy.");
  assert.deepEqual(
    result.toolResults.map((entry) => entry.tool),
    ["get_crawler_status", "get_product_import_reviews"],
    "results come back in the order the model wrote them",
  );
  assert.equal(
    result.toolResults.every((entry) => entry.data_available),
    true,
  );

  // The overlap: the review queue's query must have started while the crawler's queries
  // were still running. Run serially, it could only start after they finished — so this
  // single comparison proves concurrency without a stopwatch.
  const reviews = log.find((entry) => entry.table === "nextvo_product_import_reviews");
  const crawlerRuns = log.find((entry) => entry.table === "nextvo_crawler_runs");
  assert.ok(reviews && crawlerRuns, "both tools must have queried");
  assert.ok(
    reviews.startedAt < crawlerRuns.endedAt && crawlerRuns.startedAt < reviews.endedAt,
    `expected overlapping queries, got crawler=[${crawlerRuns.startedAt.toFixed(1)}, ${crawlerRuns.endedAt.toFixed(1)}] reviews=[${reviews.startedAt.toFixed(1)}, ${reviews.endedAt.toFixed(1)}]`,
  );

  // Two model rounds, not one per tool: the protocol asks for both in a single reply.
  assert.equal(round, 2, "exactly two provider calls: the tool request and the answer");
  assert.ok(elapsed < 600, `wall time ${elapsed.toFixed(0)}ms should stay near one tool latency, not the sum`);
});

test("a stream delivers text incrementally: first token long before the last", async () => {
  // Three SSE chunks, each 120ms apart. A buffered implementation would deliver one
  // delta at the end; a streaming one delivers three, spread across the window.
  const chunk = (text: string) =>
    new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  const done = new TextEncoder().encode("data: [DONE]\n\n");
  const pieces = ["First ", "second ", "third."];

  const fetchImpl = (async () => {
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index < pieces.length) {
          controller.enqueue(chunk(pieces[index]));
          index += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return;
        }
        controller.enqueue(done);
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;

  const arrivals: Array<{ text: string; at: number }> = [];
  const outcome = await generateStream(
    {
      task: ZENITSU_CHAT_TASK,
      agent: "zenitsu",
      messages: [{ role: "user", content: "Say it" }],
    },
    { env: ENV, fetchImpl },
    (text) => arrivals.push({ text, at: performance.now() }),
  );

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.text, "First second third.");
  assert.equal(
    arrivals.map((entry) => entry.text).join(""),
    "First second third.",
    "the deltas concatenate to exactly the final answer — no duplication, no loss",
  );
  assert.ok(arrivals.length >= 2, `expected several deltas, got ${arrivals.length}`);

  const spread = arrivals[arrivals.length - 1].at - arrivals[0].at;
  assert.ok(spread >= 200, `deltas should be spread over the stream, arrived within ${spread.toFixed(0)}ms`);
});

test("a stream that yields nothing falls back to the plain call and still answers once", async () => {
  // First attempt: a body that is not an SSE stream at all (a proxy mangled it, or the
  // provider ignored `stream: true`). Second attempt: the ordinary JSON reply.
  let attempt = 0;
  const fetchImpl = (async () => {
    attempt += 1;
    if (attempt === 1) {
      return new Response("<html>not a stream</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    }
    return jsonReply("Recovered answer.");
  }) as typeof fetch;

  const arrivals: string[] = [];
  const outcome = await generateStream(
    {
      task: ZENITSU_CHAT_TASK,
      agent: "zenitsu",
      messages: [{ role: "user", content: "Say it" }],
    },
    { env: ENV, fetchImpl },
    (text) => arrivals.push(text),
  );

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.text, "Recovered answer.");
  assert.deepEqual(arrivals, ["Recovered answer."], "the fallback emits exactly one delta — the whole answer");
  assert.ok(attempt >= 2, "the fallback re-issues the request");
  // The recovery happens *inside* one attempt — same model, second transport — so the
  // attempt history stays at one successful entry rather than showing a model switch.
  assert.equal(outcome.attempts.length, 1);
  assert.equal(outcome.attempts[0].ok, true);
});

test("streamChatCompletions reports provider failures as retryable outcomes, never throws", async () => {
  const failing = (async () => new Response("busy", { status: 503 })) as typeof fetch;
  const outcome = await streamChatCompletions(
    "https://example.test/v1",
    {},
    {
      apiKey: "k",
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      temperature: 0,
      json: false,
      timeoutMs: 1000,
      fetchImpl: failing,
      onDelta: () => {},
    },
  );
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.retryable, true, "a 503 is retryable, which is what lets the gateway fall back");
    assert.equal(outcome.status, 503);
  }
});
