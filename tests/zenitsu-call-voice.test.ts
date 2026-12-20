import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const read = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");

/** Source with comments stripped — assertions about code must not match prose about it. */
const code = (relative: string) =>
  read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");

const page = () => code("src/app/(admin)/zenitsu/call/page.tsx");
const turnRoute = () => code("src/app/api/zenitsu/call/turn/route.ts");

/**
 * The call screen's wiring, asserted at the level where the bug lived.
 *
 * The unit modules (call-audio, call-recognition) prove the behaviour; these prove the page
 * actually uses them, and in the order that makes a conversation rather than a monologue.
 */

// ---------------------------------------------------------------------------------------
// Phase 2 — the reply must be spoken once, from the audio the turn already made
// ---------------------------------------------------------------------------------------

test("the page plays the audio the turn returned instead of regenerating it", () => {
  const source = page();

  // The turn route computes audio and returns it. The bug was that the page ignored
  // `audioBase64` entirely and POSTed the same text to the speak route, so every reply was
  // synthesised twice — two provider calls, two charges, and a voice that could differ.
  assert.match(source, /payload\.voice\.audioBase64/, "the page reads the returned audio");
  assert.match(source, /await speak\(reply, \{ base64: payload\.voice\.audioBase64/, "and passes it into playback");
});

test("the turn route returns the content type with the audio", () => {
  // Without it the page builds a Blob the element cannot decode, and the call is silent
  // with no error anywhere.
  assert.match(turnRoute(), /contentType: spoken\.contentType/);
});

test("the turn payload type carries both audio fields", () => {
  assert.match(page(), /audioBase64\?: string; contentType\?: string/);
});

test("the speak route is used only when a reply has no audio of its own", () => {
  const source = page();
  // Exactly one fetch to /api/zenitsu/speak, and it is inside the branch for a reply that
  // arrived without audio (the opening line, which is transcript text, not speech).
  const occurrences = source.split("/api/zenitsu/speak").length - 1;
  assert.equal(occurrences, 1, "one speak-route call site only");

  const speakFn = source.slice(source.indexOf("const speak = useCallback("), source.indexOf("const enableAudio"));
  assert.match(speakFn, /if \(!payload\)/);
  assert.match(speakFn, /\/api\/zenitsu\/speak/);
});

// ---------------------------------------------------------------------------------------
// Phase 3 — speaker on by default, unlocked in the gesture
// ---------------------------------------------------------------------------------------

test("audio is unlocked inside the Start call gesture", () => {
  // Unlocking later, when the first reply arrives, is too late: browsers only allow it
  // from a gesture, and the call would be silent with a button on every reply.
  const source = page();
  const startCall = source.slice(source.indexOf("const startCall = useCallback("));
  const body = startCall.slice(0, startCall.indexOf("try {"));
  assert.match(body, /playerRef\.current\?\.unlock\(\)/, "unlock happens before the async work");
});

test("the player starts unmuted at full volume", () => {
  const player = code("src/lib/call-audio.ts");
  assert.match(player, /audio\.volume = 1/);
  assert.match(player, /let speakerOn = true/, "the speaker is ON by default");
});

test("a blocked play surfaces an Enable audio control and keeps the reply", () => {
  const source = page();
  assert.match(source, /playback\.blocked/, "the page renders the blocked state");
  assert.match(source, /Enable audio/, "with a control the owner can tap");
  assert.match(source, /pendingReplyRef\.current = payload/, "and the reply is kept for it");
  assert.match(source, /const enableAudio = useCallback/, "which replays the pending reply");
});

test("the speaker and the microphone are separate controls", () => {
  const source = page();
  // Two buttons, two handlers, two pieces of state. Conflating them is how a mute button
  // ends up silencing the wrong thing.
  assert.match(source, /setMuted\(!next\)/);
  assert.match(source, /controllerRef\.current\?\.mute\(\)/);
  assert.match(source, /Speaker on/);
  assert.match(source, /Speaker off/);
  assert.match(source, /Mic off/);
});

test("the UI never claims the speaker is on while muted", () => {
  const player = code("src/lib/call-audio.ts");
  // speakerOn is derived from the mute flag, not from whether audio is currently playing.
  assert.match(player, /speakerOn = !muted/);
});

// ---------------------------------------------------------------------------------------
// Phase 4 & 5 — automatic microphone, and never hearing its own voice
// ---------------------------------------------------------------------------------------

test("listening starts automatically when the call goes live", () => {
  const source = page();
  const startCall = source.slice(source.indexOf("const startCall = useCallback("));
  assert.match(startCall, /startRecognition\(\)/, "no button press required");
});

test("the microphone is paused for exactly the duration of playback", () => {
  const source = page();
  const speakFn = source.slice(source.indexOf("const speak = useCallback("), source.indexOf("const enableAudio"));

  const pauseAt = speakFn.indexOf("controllerRef.current?.pause()");
  const playAt = speakFn.indexOf("player!.play(blob)");
  const resumeAt = speakFn.indexOf("controllerRef.current?.resume()");

  assert.ok(pauseAt > -1, "the microphone is paused");
  assert.ok(playAt > -1 && pauseAt < playAt, "and paused BEFORE the first syllable");
  assert.ok(resumeAt > playAt, "and resumed only after playback returns");
  assert.match(speakFn, /finally \{/, "resumption survives a playback failure");
});

test("a transcript arriving while Zenitsu speaks is discarded", () => {
  // The last line of defence: a recognition session that was mid-flight when playback
  // began can still deliver a result after pause().
  const source = page();
  assert.match(source, /if \(speakingRef\.current\) return;/, "speaker leakage cannot become a turn");
});

test("the recogniser is built once, not on every render", () => {
  const source = page();
  assert.match(source, /if \(controllerRef\.current\) \{[\s\S]{0,80}controllerRef\.current\.start\(\);/);
});

test("browsers without speech recognition are told, not faked", () => {
  const source = page();
  const recognition = source.slice(source.indexOf("const startRecognition = useCallback("));
  assert.match(recognition.slice(0, 700), /if \(!Ctor\) \{[\s\S]{0,60}setSpeechSupport\("no"\)/);
});

// ---------------------------------------------------------------------------------------
// Phase 6 — the opening message
// ---------------------------------------------------------------------------------------

test("an incoming call speaks its opening before listening", () => {
  const source = page();
  const adopt = source.slice(source.indexOf("const adoptIncoming = useCallback("));

  const speakAt = adopt.indexOf("await speak(opening)");
  const listenAt = adopt.indexOf("startRecognition()");

  assert.ok(speakAt > -1, "the opening is spoken");
  assert.ok(listenAt > speakAt, "and listening starts after it, not underneath it");
});

test("an outgoing call speaks only the product's greeting, never an invented one", () => {
  // Superseded rule, replaced on the owner's instruction: tapping Call Zenitsu now greets
  // first — through the same /call/greeting endpoint the chat console uses. What must NOT
  // return is an opening the page makes up: no literal reaches speak() from startCall, and
  // the line that does is fetched from the product, generated by the brain, optional.
  const source = page();
  const startCall = source.slice(source.indexOf("const startCall = useCallback("), source.indexOf("const adoptedRef"));
  assert.match(startCall, /\/api\/zenitsu\/call\/greeting/, "the opening comes from the product's endpoint");
  const literalSpeaks = [...startCall.matchAll(/speak\(\s*"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(literalSpeaks, [], "no hard-coded spoken line — the brain writes the greeting");
  assert.match(startCall, /setTurns\(\[\]\)/, "the transcript starts empty");
  assert.match(startCall, /if \(endedRef\.current\) return;/, "an ended call opens no microphone");
});

// ---------------------------------------------------------------------------------------
// Phase 7 — teardown
// ---------------------------------------------------------------------------------------

test("ending a call stops audio and recognition before the network call", () => {
  const source = page();
  const endCall = source.slice(source.indexOf("const endCall = useCallback("));

  const stopPlayer = endCall.indexOf("playerRef.current?.stop()");
  const stopRecognition = endCall.indexOf("controllerRef.current?.stop()");
  const fetchAt = endCall.indexOf("await fetch(");

  assert.ok(stopPlayer > -1 && stopPlayer < fetchAt, "audio stops first");
  assert.ok(stopRecognition > -1 && stopRecognition < fetchAt, "recognition stops first");
});

test("leaving the page releases the microphone and the audio", () => {
  // The unmount cleanup is the second place both must be torn down: a navigation away
  // mid-call must not leave the device held. Anchored on code, because the `code()` helper
  // has already stripped the comment that would otherwise name this block.
  const source = page();
  const unmount = source.slice(source.indexOf("useEffect(() => { return () => {"));
  assert.ok(unmount.length > 0, "an unmount cleanup exists");
  assert.match(unmount.slice(0, 600), /controllerRef\.current\?\.stop\(\)/);
  assert.match(unmount.slice(0, 600), /playerRef\.current\?\.stop\(\)/);
});

test("a stopped controller cannot be restarted by a late recognition event", () => {
  const recognition = code("src/lib/call-recognition.ts");
  // stop() sets `stopped` before aborting, and onend checks it.
  const stopFn = recognition.slice(recognition.indexOf("stop() {"));
  assert.match(stopFn.slice(0, 200), /stopped = true/);
  assert.match(recognition, /if \(stopped \|\| fatal \|\| !wanted \|\| muted\) return;/);
});

// ---------------------------------------------------------------------------------------
// The whole cycle, driven through the real component
// ---------------------------------------------------------------------------------------

test("a complete conversation cycle runs on the real call screen", () => {
  // Not a helper test: scripts/preview/call-turn.mjs bundles the shipping page and mounts
  // it in jsdom, then drives Start call → speak → reply → speak again → End call. It
  // asserts on what was actually requested and played.
  //
  // This is the closest thing to a real call available without a browser: the component,
  // its state machine, its player and its recognition controller are the real ones.
  const output = execFileSync(process.execPath, [join(process.cwd(), "scripts", "preview", "call-turn.mjs")], {
    encoding: "utf8",
    timeout: 180_000,
  });

  for (const expected of [
    "the call started and the microphone session was opened",
    "audio was unlocked inside the Start call gesture",
    "no Speak/Listen button is needed",
    "the utterance was submitted exactly once",
    "the reply was spoken aloud with no Listen press",
    "the microphone was closed while the audio played",
    "a recognition session is open again after the reply",
    "the second sentence was captured",
    "the session was ended on the server",
  ]) {
    assert.ok(
      output.includes(`PASS  ${expected}`) || output.includes(`PASS  ${expected}`),
      `missing: ${expected}\n${output}`,
    );
  }

  assert.match(output, /ALL CHECKS PASSED/);
});
