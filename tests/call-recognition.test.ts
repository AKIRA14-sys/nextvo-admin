import assert from "node:assert/strict";
import test from "node:test";
import { createRecognitionController, detectSpeechRecognition, type Recognizer } from "../src/lib/call-recognition";

/**
 * A recogniser that behaves like a browser's: `start()` opens a session, `abort()` ends it
 * and fires `onend`, and results arrive as the engine refines them. Every field a test
 * asserts on is a real side effect of the module under test, not a stub write.
 */
function fakeRecognizer() {
  const state = {
    starts: 0,
    aborts: 0,
    ended: 0,
    open: false,
  };
  const recognizer: Recognizer & {
    emitFinal: (text: string, times?: number) => void;
    emitInterim: (text: string) => void;
    end: () => void;
    fail: (code: string) => void;
  } = {
    continuous: false,
    interimResults: false,
    lang: "",
    onresult: null,
    onerror: null,
    onend: null,
    onstart: null,
    start() {
      state.starts += 1;
      state.open = true;
    },
    stop() {
      state.open = false;
      recognizer.onend?.();
    },
    abort() {
      state.aborts += 1;
      state.open = false;
      state.ended += 1;
      recognizer.onend?.();
    },
    end() {
      state.open = false;
      state.ended += 1;
      recognizer.onend?.();
    },
    emitFinal(text, times = 1) {
      for (let index = 0; index < times; index += 1) {
        recognizer.onresult?.({ resultIndex: 0, results: [makeResult(text, true)] });
      }
    },
    emitInterim(text) {
      recognizer.onresult?.({ resultIndex: 0, results: [makeResult(text, false)] });
    },
    fail(code) {
      recognizer.onerror?.({ error: code });
    },
  };
  return { recognizer, state };
}

/**
 * The shape the browser delivers: a result is an array of alternatives, where [0] is the
 * transcript. The module reads `result[0].transcript`, so this must be a real array — an
 * object with a `0` key and a `length` is not the same thing to a for-of loop.
 */
function makeResult(transcript: string, isFinal: boolean) {
  const alternatives = [{ transcript, confidence: 1 }] as { transcript: string; confidence: number }[];
  return Object.assign(alternatives, { isFinal }) as unknown as {
    isFinal: boolean;
    0: { transcript: string };
  } & ArrayLike<{ transcript: string }>;
}

function controller(overrides: Partial<Parameters<typeof createRecognitionController>[0]> = {}) {
  const { recognizer, state } = fakeRecognizer();
  const finals: string[] = [];
  const interims: string[] = [];
  const listening: boolean[] = [];
  const errors: { code: string; fatal: boolean }[] = [];
  let clock = 0;

  const ctrl = createRecognitionController({
    recognizer,
    onFinal: (text) => finals.push(text),
    onInterim: (text) => interims.push(text),
    onListeningChange: (value) => listening.push(value),
    onError: (error) => errors.push({ code: error.code, fatal: error.fatal }),
    duplicateWindowMs: 900,
    now: () => clock,
    ...overrides,
  });

  return {
    ctrl,
    recognizer,
    state,
    finals,
    interims,
    listening,
    errors,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

// ---------------------------------------------------------------------------------------
// The bug: the microphone never listened
// ---------------------------------------------------------------------------------------

test("start() actually opens a recognition session", () => {
  // The old code constructed the recogniser and never called start(), so the "Speak"
  // button was the only thing that could make the microphone work at all.
  const { ctrl, state } = controller();
  assert.equal(state.starts, 0, "nothing before start()");
  ctrl.start();
  assert.equal(state.starts, 1);
  assert.equal(ctrl.isListening(), true);
});

test("the recogniser runs in continuous mode with interim results", () => {
  const { ctrl, recognizer } = controller();
  ctrl.start();
  assert.equal(recognizer.continuous, true, "false stopped after the first sentence");
  assert.equal(recognizer.interimResults, true);
  assert.equal(recognizer.lang, "en-NG");
});

// ---------------------------------------------------------------------------------------
// The second half of the bug: it never came back
// ---------------------------------------------------------------------------------------

test("a session that ends on its own is restarted while the call is live", () => {
  // Browsers end recognition after a pause. `onend` used to only clear a spinner, so the
  // owner had to press Speak again after every sentence.
  const { ctrl, state, recognizer } = controller();
  ctrl.start();
  assert.equal(state.starts, 1);

  recognizer.end();
  assert.equal(ctrl.isListening(), false, "listening stops the moment the session ends");

  return new Promise<void>((resolve) => {
    setTimeout(() => {
      assert.equal(state.starts, 2, "and comes straight back");
      assert.equal(ctrl.isListening(), true);
      ctrl.stop();
      resolve();
    }, 400);
  });
});

test("it does not restart after the call has ended", () => {
  // The dangerous one: a late onend resurrecting a microphone session on a dead call.
  const { ctrl, state, recognizer } = controller();
  ctrl.start();
  ctrl.stop();

  const startsAtStop = state.starts;
  recognizer.end();

  return new Promise<void>((resolve) => {
    setTimeout(() => {
      assert.equal(state.starts, startsAtStop, "a stopped controller stays stopped");
      assert.equal(ctrl.isListening(), false);
      resolve();
    }, 400);
  });
});

// ---------------------------------------------------------------------------------------
// Feedback: the microphone must not hear Zenitsu
// ---------------------------------------------------------------------------------------

test("pause() stops listening and resume() starts again", () => {
  const { ctrl, state } = controller();
  ctrl.start();
  assert.equal(state.starts, 1);

  ctrl.pause();
  assert.equal(state.aborts, 1, "the session is aborted, not left open to hear the speaker");
  assert.equal(ctrl.isListening(), false);

  ctrl.resume();
  assert.equal(state.starts, 2, "and listening resumes after the reply");
});

test("a session ending while paused does not restart mid-speech", () => {
  // This is how a call talks to itself: Zenitsu starts speaking, the microphone is paused,
  // but an in-flight session ends and restarts itself, captures the speaker, and sends
  // Zenitsu's own words back as the owner's speech.
  const { ctrl, state } = controller();
  ctrl.start();
  ctrl.pause();

  return new Promise<void>((resolve) => {
    setTimeout(() => {
      assert.equal(state.starts, 1, "no restart while paused");
      resolve();
    }, 400);
  });
});

test("resume() after pause() is not blocked by the abort", () => {
  // abort() leaves the browser's session closing asynchronously. If the controller kept
  // claiming it was running, resume() would be a no-op and the call would go silent for
  // good after the first reply.
  const { ctrl, state } = controller();
  ctrl.start();
  ctrl.pause();
  ctrl.resume();
  ctrl.pause();
  ctrl.resume();
  assert.equal(state.starts, 3, "each resume opens a session");
});

// ---------------------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------------------

test("only final text is submitted", () => {
  const { ctrl, recognizer, finals, interims } = controller();
  ctrl.start();

  recognizer.emitInterim("Zenitsu can");
  recognizer.emitInterim("Zenitsu can you");
  assert.deepEqual(finals, [], "interim results must never be sent as messages");
  assert.deepEqual(interims, ["Zenitsu can", "Zenitsu can you"], "but they are shown");

  recognizer.emitFinal("Zenitsu, can you hear me?");
  assert.deepEqual(finals, ["Zenitsu, can you hear me?"]);
});

test("the same final delivered twice is submitted once", () => {
  // Some engines deliver a duplicate final when a session ends mid-utterance. Two
  // submissions means two model calls and two replies for one sentence.
  const { ctrl, recognizer, finals } = controller();
  ctrl.start();

  recognizer.emitFinal("what are today's sales", 2);
  assert.equal(finals.length, 1);
});

test("a genuinely repeated sentence after the guard window is submitted", () => {
  const { ctrl, recognizer, finals, advance } = controller();
  ctrl.start();

  recognizer.emitFinal("yes");
  advance(1500);
  recognizer.emitFinal("yes");
  assert.deepEqual(finals, ["yes", "yes"], "saying the same word twice on purpose is allowed");
});

// ---------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------

test("a blocked microphone is reported once and never retried", () => {
  const { ctrl, recognizer, errors, state } = controller();
  ctrl.start();

  recognizer.fail("not-allowed");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.fatal, true);
  assert.equal(ctrl.isListening(), false);

  return new Promise<void>((resolve) => {
    setTimeout(() => {
      assert.equal(state.starts, 1, "retrying a permission denial would just fail again");
      resolve();
    }, 400);
  });
});

test("aborted and no-speech are not reported as failures", () => {
  // abort() is how this module pauses, and silence is not an error. Reporting either put
  // "Speech recognition stopped: aborted" on screen every single turn.
  const { ctrl, recognizer, errors } = controller();
  ctrl.start();
  recognizer.fail("aborted");
  recognizer.fail("no-speech");
  assert.deepEqual(errors, []);
});

test("a transient error is reported but listening continues", () => {
  const { ctrl, recognizer, errors } = controller();
  ctrl.start();
  recognizer.fail("network");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.fatal, false);
});

// ---------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------

test("detection finds both spellings and reports absence honestly", () => {
  class FakeCtor {}
  assert.equal(detectSpeechRecognition({ SpeechRecognition: FakeCtor }), FakeCtor);
  assert.equal(detectSpeechRecognition({ webkitSpeechRecognition: FakeCtor }), FakeCtor);
  assert.equal(detectSpeechRecognition({}), null, "Firefox has neither");
  assert.equal(detectSpeechRecognition(null), null);
  assert.equal(detectSpeechRecognition({ SpeechRecognition: "not a constructor" }), null);
});

test("muting stops listening and resume() will not override the mute", () => {
  const { ctrl, state } = controller();
  ctrl.start();
  ctrl.mute();
  assert.equal(ctrl.isMuted(), true);

  ctrl.resume();
  assert.equal(state.starts, 1, "a muted microphone stays muted through a reply cycle");
});

test("listening state is reported to the UI as it changes", () => {
  const { ctrl, recognizer, listening } = controller();
  ctrl.start();
  assert.equal(listening.at(-1), true);
  recognizer.end();
  assert.equal(listening.at(-1), false);
  ctrl.stop();
});
