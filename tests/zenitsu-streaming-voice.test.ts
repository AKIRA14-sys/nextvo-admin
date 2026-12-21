/**
 * Provider-independent streaming voice pipeline (this brief, Parts 2/3/4/5/9).
 *
 * What is proven here, and how:
 *
 * - **SentenceBuffer** — the phrase detection that turns deltas into speakable units:
 *   abbreviations, decimals, split deltas, accumulation of tiny fragments, flush.
 * - **streamAnswerPhase** — the shared pipeline both call transports run: overlap
 *   (a phrase is spoken while the model is still generating), tool-round suppression
 *   (tool JSON never reaches the speaker), sequence-ordered chunks despite out-of-order
 *   TTS completion, one honest audio_error, cancellation that emits nothing.
 * - **Provider adapters** — Gemini's native SSE format (its own extractor, thoughts
 *   excluded), content-only deltas (reasoning never forwarded), and a caller abort that
 *   stops the chain before it spends anything.
 * - **Route contracts** — both transports opt in via `stream`, delegate to the one
 *   pipeline, and abort on disconnect.
 *
 * Provider network tests use scripted fetch doubles — no live keys are needed, and no
 * live provider is claimed to have been contacted.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { SentenceBuffer } from "../src/lib/server/zenitsu/sentence-buffer";
import { streamAnswerPhase, type CallStreamEvent } from "../src/lib/server/zenitsu/call-stream";
import { geminiStream } from "../src/lib/server/ai/providers/gemini";
import { contentFromSsePayload, streamChatCompletions } from "../src/lib/server/ai/providers/openai-compatible";
import { generateStream } from "../src/lib/server/ai/gateway";
import { ZENITSU_CHAT_TASK } from "../src/lib/server/zenitsu/agent";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitUntil timed out");
    await wait(10);
  }
}

// ---------------------------------------------------------------------------------------
// SentenceBuffer
// ---------------------------------------------------------------------------------------

describe("SentenceBuffer", () => {
  it("splits on terminal punctuation followed by whitespace", () => {
    const buffer = new SentenceBuffer();
    assert.deepEqual(buffer.push("Good morning, sir. "), ["Good morning, sir."]);
    assert.equal(buffer.pending, "");
  });

  it("waits for whitespace before accepting a period", () => {
    const buffer = new SentenceBuffer();
    assert.deepEqual(buffer.push("The store made ₦40,000."), [], "a period at the buffer end may still grow");
    // The mid-buffer period now has its whitespace and releases; the final sentence
    // has no trailing space yet, so it waits — for the next delta or for flush().
    assert.deepEqual(buffer.push(" Actually no."), ["The store made ₦40,000."]);
    assert.equal(buffer.flush(), "Actually no.");
  });

  it("never splits a decimal number", () => {
    const buffer = new SentenceBuffer();
    assert.deepEqual(buffer.push("That is 3.5 tonnes exactly. "), ["That is 3.5 tonnes exactly."]);
  });

  it("does not split known abbreviations or initials", () => {
    const buffer = new SentenceBuffer();
    assert.deepEqual(buffer.push("Mr. Adeniyi paid. "), ["Mr. Adeniyi paid."]);
    const initials = new SentenceBuffer();
    assert.deepEqual(initials.push("J. K. Obi said so. "), ["J. K. Obi said so."]);
  });

  it("accepts ? and ! at the end of the buffer without waiting", () => {
    const buffer = new SentenceBuffer();
    assert.deepEqual(buffer.push("Did he pay?"), ["Did he pay?"]);
  });

  it("accumulates tiny fragments until they are worth speaking", () => {
    const buffer = new SentenceBuffer({ minPhraseChars: 8 });
    assert.deepEqual(buffer.push("Yes. "), [], "too short on its own");
    assert.deepEqual(buffer.push("I can see the order now. "), ["Yes. I can see the order now."]);
  });

  it("extracts several sentences from one delta", () => {
    // minPhraseChars: 1 so four-character sentences are not accumulated with their
    // successor — the accumulation rule is proven by its own test above.
    const buffer = new SentenceBuffer({ minPhraseChars: 1 });
    assert.deepEqual(buffer.push("One. Two! Three? "), ["One.", "Two!", "Three?"]);
  });

  it("releases the last sentence on flush, never losing words", () => {
    const buffer = new SentenceBuffer();
    buffer.push("First sentence. The last one has no trailing space");
    assert.equal(buffer.flush(), "The last one has no trailing space");
    assert.equal(buffer.flush(), null, "flush is idempotent");
  });

  it("cuts an over-long punctuation-free buffer at a clause boundary", () => {
    const buffer = new SentenceBuffer({ maxPhraseChars: 60 });
    const phrases = buffer.push("word ".repeat(40));
    assert.ok(phrases.length >= 1, "the megaphrase was cut");
    assert.ok(buffer.pending.length <= 60, `pending stayed bounded: ${buffer.pending.length}`);
  });

  it("treats a paragraph break as a boundary", () => {
    const buffer = new SentenceBuffer();
    assert.deepEqual(buffer.push("First paragraph.\n\nSecond line starts here"), ["First paragraph."]);
  });

  it("clear() discards everything held", () => {
    const buffer = new SentenceBuffer();
    buffer.push("half a sentence");
    buffer.clear();
    assert.equal(buffer.pending, "");
    assert.equal(buffer.flush(), null);
  });
});

// ---------------------------------------------------------------------------------------
// streamAnswerPhase — the shared pipeline
// ---------------------------------------------------------------------------------------

type DoneLike = { reply?: string; voice?: Record<string, unknown>; ended?: boolean };

function collector() {
  const events: CallStreamEvent[] = [];
  return { events, emit: (event: CallStreamEvent) => events.push(event) };
}

describe("streamAnswerPhase", () => {
  it("speaks the first phrase while the model is still generating (overlap)", async () => {
    const { events, emit } = collector();
    const spoken: string[] = [];
    let phraseWasSpokenBeforeAnswerResolved = false;

    const outcome = await streamAnswerPhase<DoneLike>({
      emit,
      speakPhrase: async (text) => {
        spoken.push(text);
        return { ok: true, audio: new TextEncoder().encode(text), contentType: "audio/mpeg" };
      },
      voiceWhenNoAudio: { generated: false, reason: "none" },
      runAnswer: async (hooks) => {
        hooks.onDelta("Your store has three pending orders. The rest of the answer arrives after this.");
        await waitUntil(() => spoken.length >= 1);
        phraseWasSpokenBeforeAnswerResolved = true;
        return { done: { reply: "Your store has three pending orders. The rest of the answer arrives after this." } };
      },
    });

    assert.equal(phraseWasSpokenBeforeAnswerResolved, true, "first phrase spoken before the answer resolved");
    assert.ok(spoken[0].includes("three pending orders"), `first phrase was: ${spoken[0]}`);
    const chunks = events.filter((event) => event.type === "audio_chunk");
    assert.ok(chunks.length >= 1, "chunks were emitted");
    assert.ok(!("done" in outcome === false), "outcome returned");
    const done = events.find((event) => event.type === "done");
    assert.ok(done, "a done event was emitted");
    assert.deepEqual((done as { voice?: { streamed?: boolean } }).voice?.streamed, true);
  });

  it("never speaks tool JSON; the round is announced instead", async () => {
    const { events, emit } = collector();
    const spoken: string[] = [];

    await streamAnswerPhase<DoneLike>({
      emit,
      speakPhrase: async (text) => {
        spoken.push(text);
        return { ok: true, audio: new TextEncoder().encode(text), contentType: "audio/mpeg" };
      },
      voiceWhenNoAudio: { generated: false, reason: "none" },
      runAnswer: async (hooks) => {
        hooks.onDelta('{"tools": [{"tool": "revenue_summary", "args": {}}]}');
        hooks.onToolRound(["revenue_summary"]);
        hooks.onDelta("You made ₦120,000 today. ");
        return { done: { reply: "You made ₦120,000 today." } };
      },
    });

    assert.ok(
      spoken.every((phrase) => !phrase.includes("tools") && !phrase.includes("{")),
      `tool JSON reached the speaker: ${JSON.stringify(spoken)}`,
    );
    assert.deepEqual(spoken, ["You made ₦120,000 today."], "only the final answer's phrases were synthesised");
    const tool = events.find((event) => event.type === "tool");
    assert.ok(tool, "the tool event was emitted for the client to announce");
    assert.deepEqual((tool as { tools?: string[] }).tools, ["revenue_summary"]);
  });

  it("emits chunks in phrase order even when TTS finishes out of order", async () => {
    const { events, emit } = collector();
    const phraseOne = "The first phrase is slow to synthesise.";
    const phraseTwo = "The second phrase is fast.";

    await streamAnswerPhase<DoneLike>({
      emit,
      speakPhrase: async (text) => {
        // First phrase takes longer than the second — completion order is inverted.
        await wait(text === phraseOne ? 80 : 5);
        return { ok: true, audio: new TextEncoder().encode(text), contentType: "audio/mpeg" };
      },
      voiceWhenNoAudio: { generated: false, reason: "none" },
      runAnswer: async (hooks) => {
        hooks.onDelta(`${phraseOne} ${phraseTwo} `);
        return { done: { reply: `${phraseOne} ${phraseTwo}` } };
      },
    });

    const chunks = events.filter((event) => event.type === "audio_chunk") as Array<{
      sequence: number;
      audioBase64: string;
    }>;
    assert.equal(chunks.length, 2, "both phrases produced audio");
    assert.deepEqual(
      chunks.map((chunk) => chunk.sequence),
      [0, 1],
      "sequence numbers are contiguous",
    );
    const decoded = chunks.map((chunk) => new TextDecoder().decode(Buffer.from(chunk.audioBase64, "base64")));
    assert.deepEqual(decoded, [phraseOne, phraseTwo], "chunks arrive in phrase order, not completion order");
  });

  it("reports a TTS failure once, keeps the text, and still completes", async () => {
    const { events, emit } = collector();

    await streamAnswerPhase<DoneLike>({
      emit,
      speakPhrase: async () => ({ ok: false, message: "Fish Audio refused the request (429)." }),
      voiceWhenNoAudio: { generated: false, reason: "none" },
      runAnswer: async (hooks) => {
        hooks.onDelta("The text survives regardless. ");
        return { done: { reply: "The text survives regardless." } };
      },
    });

    const audioErrors = events.filter((event) => event.type === "audio_error");
    assert.equal(audioErrors.length, 1, "exactly one honest audio_error, not one per phrase");
    assert.match((audioErrors[0] as { reason: string }).reason, /429/);
    const done = events.find((event) => event.type === "done") as { voice?: { generated?: boolean } };
    assert.equal(done.voice?.generated, false, "voice says generated: false");
    const deltas = events.filter((event) => event.type === "delta");
    assert.ok(deltas.length > 0, "the text still streamed to the transcript");
  });

  it("emits no audio events at all when no speech provider is configured", async () => {
    const { events, emit } = collector();

    await streamAnswerPhase<DoneLike>({
      emit,
      speakPhrase: null,
      voiceWhenNoAudio: { generated: false, reason: "FISH_API_KEY is not set, so no audio was generated." },
      runAnswer: async (hooks) => {
        hooks.onDelta("Spoken? No. ");
        return { done: { reply: "Spoken? No." } };
      },
    });

    assert.equal(events.filter((event) => event.type === "audio_chunk").length, 0);
    assert.equal(events.filter((event) => event.type === "audio_error").length, 0);
    const done = events.find((event) => event.type === "done") as { voice?: { reason?: string } };
    assert.match(done.voice?.reason ?? "", /FISH_API_KEY/);
    assert.ok(events.some((event) => event.type === "done"));
  });

  it("emits nothing after cancellation — an abandoned turn goes silent", async () => {
    const { events, emit } = collector();
    const abort = new AbortController();

    await streamAnswerPhase<DoneLike>({
      emit,
      signal: abort.signal,
      speakPhrase: async (text) => ({ ok: true, audio: new TextEncoder().encode(text), contentType: "audio/mpeg" }),
      voiceWhenNoAudio: { generated: false, reason: "none" },
      runAnswer: async (hooks) => {
        hooks.onDelta("Some text. ");
        abort.abort(); // the client disconnected mid-generation
        return { done: { reply: "Some text." } };
      },
    });

    assert.equal(events.filter((event) => event.type === "done").length, 0, "no done after abort");
    assert.equal(events.filter((event) => event.type === "audio_chunk").length, 0, "no chunks after abort");
  });

  it("routes an answer-phase failure through the error event, never a done", async () => {
    const { events, emit } = collector();

    const outcome = await streamAnswerPhase<DoneLike>({
      emit,
      speakPhrase: null,
      voiceWhenNoAudio: { generated: false, reason: "none" },
      runAnswer: async () => ({ error: { error: "All free AI providers are unavailable right now." }, status: 502 }),
    });

    assert.ok("error" in outcome);
    const error = events.find((event) => event.type === "error") as { error?: string; status?: number };
    assert.ok(error, "an error event was emitted");
    assert.equal(error.status, 502);
    assert.equal(events.filter((event) => event.type === "done").length, 0, "failures are never a done");
  });
});

// ---------------------------------------------------------------------------------------
// Provider adapters
// ---------------------------------------------------------------------------------------

const sseResponse = (lines: string[]) =>
  new Response(lines.map((line) => `data: ${line}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  }) as unknown as Response;

describe("provider streaming", () => {
  it("Gemini's native SSE stream parses with its own extractor, thoughts excluded", async () => {
    const arrivals: string[] = [];
    const result = await geminiStream({
      apiKey: "test-key",
      model: "gemini-3.1-flash-lite",
      messages: [{ role: "user", content: "Hi" }],
      maxTokens: 100,
      temperature: 0,
      json: false,
      timeoutMs: 5000,
      fetchImpl: (async () =>
        sseResponse([
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "Thinking…", thought: true }] } }] }),
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello " }, { text: "sir." }] } }] }),
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }] }),
        ])) as typeof fetch,
      onDelta: (delta) => arrivals.push(delta),
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.text, "Thinking…Hello sir.", "thought text accumulates for a complete answer");
    assert.deepEqual(arrivals, ["Hello ", "sir."], "thought parts are never forwarded to the voice/transcript");
    assert.equal(result.finishReason, "STOP");
  });

  it("Gemini's stream reports an empty stream as retryable so the gateway falls back", async () => {
    const result = await geminiStream({
      apiKey: "test-key",
      model: "gemini-3.1-flash-lite",
      messages: [{ role: "user", content: "Hi" }],
      maxTokens: 100,
      temperature: 0,
      json: false,
      timeoutMs: 5000,
      fetchImpl: (async () => sseResponse([])) as typeof fetch,
      onDelta: () => {},
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.retryable, true);
    assert.equal(result.status, 502);
  });

  it("an external abort is a non-retryable 499, never a timeout", async () => {
    const abort = new AbortController();
    abort.abort();
    const result = await geminiStream({
      apiKey: "test-key",
      model: "gemini-3.1-flash-lite",
      messages: [{ role: "user", content: "Hi" }],
      maxTokens: 100,
      temperature: 0,
      json: false,
      timeoutMs: 5000,
      signal: abort.signal,
      fetchImpl: (async () => {
        throw new DOMException("aborted", "AbortError");
      }) as typeof fetch,
      onDelta: () => {},
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.status, 499);
    assert.equal(result.retryable, false, "an abandoned request must not trigger the fallback chain");
  });

  it("contentFromSsePayload forwards content only — reasoning stays internal", () => {
    assert.equal(contentFromSsePayload({ choices: [{ delta: { content: "hi" } }] }), "hi");
    assert.equal(contentFromSsePayload({ choices: [{ delta: { reasoning_content: "secret working" } }] }), "");
    assert.equal(contentFromSsePayload({ choices: [] }), "");
  });

  it("streamChatCompletions never forwards a reasoning side-channel as content", async () => {
    const arrivals: string[] = [];
    const result = await streamChatCompletions(
      "https://example.test/v1",
      {},
      {
        apiKey: "k",
        model: "m",
        messages: [{ role: "user", content: "Hi" }],
        maxTokens: 100,
        temperature: 0,
        json: false,
        timeoutMs: 5000,
        fetchImpl: (async () =>
          sseResponse([
            JSON.stringify({ choices: [{ delta: { reasoning_content: "internal thought" } }] }),
            JSON.stringify({ choices: [{ delta: { content: "The answer." } }] }),
            "[DONE]",
          ])) as typeof fetch,
        onDelta: (delta) => arrivals.push(delta),
      },
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(arrivals, ["The answer."], "reasoning never reaches the transcript or the voice");
    assert.match(result.text, /internal thought/, "the full text still includes it for a complete answer");
  });

  it("a caller abort stops generateStream before it spends a single attempt", async () => {
    let fetches = 0;
    const abort = new AbortController();
    abort.abort();
    const outcome = await generateStream(
      {
        task: ZENITSU_CHAT_TASK,
        agent: "zenitsu",
        messages: [{ role: "user", content: "Hi" }],
      },
      {
        env: { NVIDIA_API_KEY: "test-key" } as unknown as NodeJS.ProcessEnv,
        signal: abort.signal,
        fetchImpl: (async () => {
          fetches += 1;
          throw new Error("must not be called");
        }) as typeof fetch,
      },
      () => {},
    );
    assert.equal(outcome.ok, false);
    assert.equal(fetches, 0, "no provider was contacted after the abort");
  });
});

// ---------------------------------------------------------------------------------------
// Route contracts
// ---------------------------------------------------------------------------------------

describe("the call transports share one streaming contract", () => {
  const browserRoute = readFileSync("src/app/api/zenitsu/call/turn/route.ts", "utf8");
  const mobileRoute = readFileSync("src/app/api/mobile/calls/turn/route.ts", "utf8");
  const conversation = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");

  for (const [name, source] of [
    ["browser", browserRoute],
    ["mobile", mobileRoute],
  ] as const) {
    it(`${name}: stream is opt-in, delegated to the shared pipeline, aborted on disconnect`, () => {
      assert.match(source, /stream: z\.boolean\(\)\.optional\(\)/, `${name} body has stream`);
      assert.match(source, /streamAnswerPhase/, `${name} uses the one pipeline`);
      assert.match(source, /application\/x-ndjson/, `${name} answers NDJSON`);
      assert.match(source, /cancel\(\) \{[\s\S]{0,160}?abort\.abort\(\);/, `${name} aborts when the reader goes away`);
      assert.match(source, /signal: abort\.signal/, `${name} threads the signal through`);
      assert.match(
        source,
        /runAnswer: \(hooks\) => answerPhase\(hooks, \{ skipAudio: true/,
        `${name} skips whole-reply TTS`,
      );
    });
  }

  it("the JSON (non-stream) response is untouched on both transports", () => {
    // One answer phase, two shapes: without `stream` the payload is the classic object.
    assert.match(browserRoute, /const result = await answerPhase\(\);/);
    assert.match(browserRoute, /if \("done" in result\) return json\(result\.done, 200\);/);
    assert.match(mobileRoute, /const result = await answerPhase\(\);/);
    assert.match(mobileRoute, /if \("done" in result\) return json\(result\.done, 200\);/);
  });

  it("the engine forwards deltas from the gateway into the call flow", () => {
    assert.match(conversation, /onDelta\?: \(delta: string\) => void/);
    assert.match(conversation, /onDelta: options\.onDelta/);
    assert.match(conversation, /generateStream/);
  });

  it("a disconnect during generation is not persisted as an answer nobody heard", () => {
    for (const source of [browserRoute, mobileRoute]) {
      assert.match(source, /opts\?\.signal\?\.aborted/);
      assert.match(source, /status: 499/);
    }
  });
});
