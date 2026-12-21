/**
 * Live-call presence (owner request, this session):
 *
 * 1. Tapping "Call Zenitsu" talks first — the greeting G1 gave the chat console now
 *    reaches the call page too, through the same endpoint.
 * 2. During a call, tool/task rounds are announced WHILE they run — the turn route
 *    streams a `tool` event per round and both surfaces speak it before the answer.
 * 3. Ten seconds of silence → "Are you there, sir?" → ten more → the call ends itself.
 *
 * Everything asserted here is either a unit (the shared rule module) or a source
 * contract on the two surfaces and the route — the sandbox has no browser, so the
 * behaviour is proven where it is decided, and the wiring that carries it is proven
 * to exist in the right order.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  ARE_YOU_THERE,
  SILENCE_END_MS,
  SILENCE_END_MESSAGE,
  SILENCE_NUDGE_MS,
  announcementForTools,
  silenceAction,
} from "../src/lib/call-announcements";
import { CALL_TOOLS } from "../src/lib/server/zenitsu/conversation";

const route = readFileSync("src/app/api/zenitsu/call/turn/route.ts", "utf8");
const pipeline = readFileSync("src/lib/server/zenitsu/call-stream.ts", "utf8");
const page = readFileSync("src/app/(admin)/zenitsu/call/page.tsx", "utf8");
const consoleSource = readFileSync("src/components/zenitsu/CallConsole.tsx", "utf8");
const conversation = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");

describe("tool announcements", () => {
  it("names every call tool, so no round ever falls to silence", () => {
    for (const tool of CALL_TOOLS) {
      const line = announcementForTools([tool]);
      assert.ok(line, `${tool} has no spoken phrase`);
      assert.match(line, /sir/, `${tool}'s phrase keeps the configured address`);
      assert.ok(line.length <= 90, `${tool}'s phrase is spoken over live work — keep it short`);
    }
  });

  it("falls back to an honest generic line for an unknown tool", () => {
    const line = announcementForTools(["some_future_tool"]);
    assert.ok(line, "an unrecognised tool still announces itself");
    assert.match(line, /One moment, sir/);
  });

  it("says nothing when no tool ran", () => {
    assert.equal(announcementForTools([]), null);
  });

  it("fires from the engine through runZenitsuTurn into the shared pipeline", () => {
    // The hook exists on the wrapper (not just converse), the route delegates to the
    // shared streaming pipeline, and the pipeline emits the event — that chain is the
    // difference between "the engine supports it" and "the call hears it while the
    // tools are still running".
    assert.match(conversation, /onToolRound\?: \(toolNames: string\[\]\) => void/);
    assert.match(conversation, /onToolRound: options\.onToolRound/);
    assert.match(route, /streamAnswerPhase/);
    assert.match(route, /runAnswer: \(hooks\) => answerPhase\(hooks,/);
    assert.match(pipeline, /emit\(\{ type: "tool", tools \}\)/);
    assert.match(pipeline, /emit\(\{ type: "delta", text: delta \}\)|type: "delta"/);
  });
});

describe("the silence nudge", () => {
  const base = {
    live: true,
    thinking: false,
    speaking: false,
    active: false,
    muted: false,
    nudged: false,
    silenceMs: 0,
  };

  it("is ten seconds to the nudge and ten more to the end", () => {
    assert.equal(SILENCE_NUDGE_MS, 10_000);
    assert.equal(SILENCE_END_MS, 10_000);
    assert.equal(ARE_YOU_THERE, "Are you there, sir?");
    assert.ok(SILENCE_END_MESSAGE.length > 0, "the auto-end says why, honestly");
  });

  it("waits below the threshold and nudges at it", () => {
    assert.equal(silenceAction({ ...base, silenceMs: 9_999 }).kind, "wait");
    assert.equal(silenceAction({ ...base, silenceMs: 10_000 }).kind, "nudge");
  });

  it("ends only after a nudge and a second full window of nothing", () => {
    assert.equal(silenceAction({ ...base, nudged: true, silenceMs: 9_999 }).kind, "wait");
    assert.equal(silenceAction({ ...base, nudged: true, silenceMs: 10_000 }).kind, "end");
    // A response resets the stretch: back to a fresh first window.
    assert.equal(silenceAction({ ...base, nudged: false, silenceMs: 10_000 }).kind, "nudge");
  });

  it("freezes the clock for everything that is not genuine absence", () => {
    for (const frozen of [
      { live: false },
      { thinking: true },
      { speaking: true },
      { active: true },
      { muted: true },
    ] as const) {
      assert.equal(silenceAction({ ...base, ...frozen, silenceMs: 60_000 }).kind, "wait", JSON.stringify(frozen));
    }
  });
});

describe("the streamed turn contract", () => {
  it("the route streams only when asked, and NDJSON is actually NDJSON", () => {
    assert.match(route, /stream: z\.boolean\(\)\.optional\(\)/);
    assert.match(route, /if \(parsed\.data\.stream\)/);
    assert.match(route, /application\/x-ndjson/);
    // The event vocabulary lives in the shared pipeline both transports use.
    for (const marker of ['type: "done"', 'type: "error"', 'type: "audio_chunk"', 'type: "audio_error"']) {
      assert.ok(pipeline.includes(marker), `pipeline emits ${marker}`);
    }
    // One answer phase feeds both shapes — a second copy is where they would drift.
    assert.ok(route.includes("answerPhase("), "the route still owns one answer phase");
  });

  it("the default response is still the plain JSON payload", () => {
    // Without stream, the route returns the collected result — the contract the
    // mobile app and the existing tests depend on.
    assert.match(route, /const result = await answerPhase\(\);/);
    assert.match(route, /if \("done" in result\) return json\(result\.done, 200\);/);
  });

  it("both surfaces ask for the stream and speak the first tool round once", () => {
    for (const [name, source] of [
      ["call page", page],
      ["call console", consoleSource],
    ] as const) {
      assert.match(source, /stream: true/, `${name} opts into the stream`);
      assert.match(source, /announcementForTools\(/, `${name} turns tool names into speech`);
      assert.match(source, /if \(!announced\)/, `${name} speaks only the first round`);
      assert.match(source, /await playChain;/, `${name} drains the serial playback queue before the turn ends`);
      assert.match(source, /enqueueSpeech\(/, `${name} queues announcements and phrase chunks on one chain`);
      assert.match(source, /event\.type === "audio_chunk"/, `${name} plays phrase audio as it arrives`);
      assert.match(source, /event\.type === "delta"/, `${name} paints the transcript while the model writes`);
      assert.match(source, /event\.type === "done" \|\| event\.type === "error"/, `${name} reads the terminal event`);
    }
  });
});

describe("the greeting reaches both call surfaces", () => {
  it("the call page greets before the microphone opens", () => {
    assert.match(page, /\/api\/zenitsu\/call\/greeting/);
    const startCall = page.slice(page.indexOf("const startCall"), page.indexOf("const adoptedRef"));
    const greetingAt = startCall.indexOf("/api/zenitsu/call/greeting");
    const recognitionAt = startCall.indexOf("startRecognition();");
    assert.ok(greetingAt > 0, "the greeting lives inside startCall");
    assert.ok(recognitionAt > greetingAt, "the greeting is spoken before recognition opens");
    assert.match(startCall, /if \(endedRef\.current\) return;/, "an ended call opens no microphone");
  });

  it("the chat console keeps its G1 greeting", () => {
    assert.match(consoleSource, /\/api\/zenitsu\/call\/greeting/);
  });
});

describe("both surfaces watch the silence", () => {
  it("the call page runs the detector while live", () => {
    assert.match(page, /silenceAction\(\{/);
    assert.match(page, /void endCall\("timeout"\);/);
    assert.match(page, /setHangup\(SILENCE_END_MESSAGE\)/);
    assert.match(page, /lastActivityRef\.current = Date\.now\(\);/);
    // Activity hooks: the owner speaking and Zenitsu finishing both reset the clock.
    const resets = page.match(/lastActivityRef\.current = Date\.now\(\);/g)?.length ?? 0;
    assert.ok(resets >= 4, `expected resets at speak-finally, say-entry, say-finally, nudge — found ${resets}`);
  });

  it("the console runs the same detector with the same rule", () => {
    assert.match(consoleSource, /silenceAction\(\{/);
    assert.match(consoleSource, /void endCall\("timeout"\);/);
    assert.match(consoleSource, /setError\(SILENCE_END_MESSAGE\)/);
    const resets = consoleSource.match(/lastActivityRef\.current = Date\.now\(\);/g)?.length ?? 0;
    assert.ok(resets >= 4, `expected four activity resets in the console — found ${resets}`);
  });
});
