import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  CALL_DISCLOSURES,
  CALL_TRANSPORT_NOTE,
  MAX_CALL_SECONDS,
  MAX_TURN_CHARS,
  speechRecognitionFeature,
  voiceForCall,
} from "../src/lib/server/zenitsu/call";

/**
 * STEP 6 — calling.
 *
 * The brief asks for a real-time call experience. What this project can honestly provide
 * is a voice call whose microphone and speaker live in the page, with the transcript
 * stored and labelled. These tests pin the parts that must not be fudged: the limits, the
 * disclosures the UI is required to show, and the fact that no surface claims audio was
 * verified when it was produced by a browser recogniser.
 */

const callPage = () =>
  readFileSync(join(process.cwd(), "src", "app", "(admin)", "zenitsu", "call", "page.tsx"), "utf8");
const turnRoute = () =>
  readFileSync(join(process.cwd(), "src", "app", "api", "zenitsu", "call", "turn", "route.ts"), "utf8");
const sessionRoute = () =>
  readFileSync(join(process.cwd(), "src", "app", "api", "zenitsu", "call", "route.ts"), "utf8");

// -------------------------------------------------------------------------------------
// Limits
// -------------------------------------------------------------------------------------

test("a call is bounded so an abandoned tab cannot bill turns forever", () => {
  assert.ok(MAX_CALL_SECONDS > 0);
  assert.ok(MAX_CALL_SECONDS <= 60 * 60, "an hour is already generous for a voice session");
  assert.match(callPage(), /MAX_CALL_SECONDS/, "the page enforces the same number as the server");
});

test("a spoken turn is shorter than a written one, because it is heard", () => {
  assert.ok(MAX_TURN_CHARS > 0 && MAX_TURN_CHARS <= 1500);
  assert.ok(MAX_TURN_CHARS < 1500, "the chat limit would be nearly two minutes of speech");
});

test("the turn route and the page agree on the limit", () => {
  assert.match(turnRoute(), /MAX_TURN_CHARS/);
  assert.match(turnRoute(), /MAX_CALL_SECONDS/);
});

// -------------------------------------------------------------------------------------
// Honesty about the audio path
// -------------------------------------------------------------------------------------

test("the transport note says where the audio is processed", () => {
  assert.match(CALL_TRANSPORT_NOTE, /browser/i);
  assert.match(CALL_TRANSPORT_NOTE, /not independently verified/i);

  // This test used to accept "not by a server", and the note said exactly that. It was
  // untrue: Chrome streams the audio to Google and Edge to Microsoft. A privacy statement
  // that is wrong is worse than none, so the note must now say the audio leaves the device.
  assert.doesNotMatch(CALL_TRANSPORT_NOTE, /not by a server/i);
  assert.match(CALL_TRANSPORT_NOTE, /streamed|sent/i);
  assert.match(CALL_TRANSPORT_NOTE, /Google|Microsoft/i);

  // And it must not claim an on-device recogniser, which is what the old wording implied.
  assert.doesNotMatch(CALL_TRANSPORT_NOTE, /browser's own recogni[sz]er/i);
});

test("the call disclosures do not claim the transcription is local", () => {
  assert.ok(CALL_DISCLOSURES.length >= 3);
  const joined = CALL_DISCLOSURES.join(" ");
  assert.doesNotMatch(joined, /transcribed in your browser\./i, "it is not transcribed in the browser");
  assert.match(joined, /never the audio|only the text/i, "the true part: audio does not reach this server");
});

test("the page shows the transport note, not just holds it", () => {
  assert.match(callPage(), /CALL_TRANSPORT_NOTE/);
});

test("the disclosures cover microphone use, transcript storage and permissions", () => {
  const joined = CALL_DISCLOSURES.join(" ");
  assert.match(joined, /microphone/i);
  // Not "transcribed in your browser": that was the false line. What must be disclosed is
  // that the browser's speech service does the transcribing and the audio does not come here.
  assert.match(joined, /speech service|transcribed by your browser/i);
  assert.match(joined, /never the audio|only the text/i);
  assert.match(joined, /cannot spend money/i);
  assert.match(callPage(), /CALL_DISCLOSURES/, "and the page renders them before the call");
});

test("no surface claims the transcript was verified server-side", () => {
  const page = callPage();
  // The page may say "not ... verified"; it must not claim verification.
  assert.ok(!/transcript (is|was) verified/i.test(page));
  // The footer explains that origin is recorded. Match on collapsed whitespace so JSX
  // line-wrapping cannot make a true statement look absent.
  const flat = page.replace(/\s+/g, " ");
  assert.match(flat, /stored with their origin/i);
  assert.match(flat, /never presented as server-verified/i);
});

// -------------------------------------------------------------------------------------
// Voice configuration is never guessed
// -------------------------------------------------------------------------------------

test("no voice id means no voice, rather than a default", () => {
  assert.equal(voiceForCall({}), undefined);
  assert.equal(voiceForCall({ FISH_VOICE_ID_ZENITSU: "   " }), undefined);
  assert.equal(voiceForCall({ FISH_VOICE_ID_ZENITSU: "abc123" }), "abc123");
});

test("the turn route degrades to text rather than losing the answer", () => {
  const source = turnRoute();
  // Audio is generated after the text is stored, and a TTS failure is reported in the
  // response instead of thrown.
  const storeAt = source.indexOf('p_role: "zenitsu"');
  const speakAt = source.indexOf("await speak(");
  assert.ok(storeAt !== -1 && speakAt !== -1);
  assert.ok(storeAt < speakAt, "the answer is stored before audio is attempted");
  assert.match(source, /generated: false/, "and the absence of audio is stated");
});

// -------------------------------------------------------------------------------------
// The transcript origin rule
// -------------------------------------------------------------------------------------

test("only the server sets a server origin", () => {
  const source = turnRoute();
  assert.match(source, /p_origin: serverOrigin \? "server" : "typed"/);
  // And the origin is computed, never read from the request body.
  assert.ok(!/p_origin:\s*parsed\.data\./.test(source), "origin must never come from the client");
});

test("the owner's speech is recorded as browser origin", () => {
  assert.match(turnRoute(), /p_origin: "browser"/);
});

test("a call runs the same engine as chat, with a deliberate allow-list", () => {
  const source = turnRoute();
  assert.match(source, /runZenitsuTurn/, "a call is a channel, not a different assistant");
  // Stage Two: the call's set is the exported CALL_TOOLS — business, inventory, supplier
  // detail, import review, crawler, approvals (raise and read) and ending this call —
  // decided in one place rather than an inline list that silently drifts.
  assert.match(source, /allowed:\s*CALL_TOOLS/, "the route passes the deliberate call set");
  assert.match(
    source,
    /callSessionId:\s*sessionId/,
    "the session id comes from the authenticated request, never from the model",
  );
  // A voice call may raise an approval request — the owner asked for that — but no tool
  // on any surface can decide one: the decision RPC is reachable only from the owner's
  // approval centre, so a call can never approve what it just asked for.
  for (const file of [
    "src/lib/server/zenitsu/tools.ts",
    "src/lib/server/zenitsu/supplier-tools.ts",
    "src/lib/server/zenitsu/conversation.ts",
    "src/app/api/zenitsu/call/turn/route.ts",
  ]) {
    const toolSource = readFileSync(join(process.cwd(), file), "utf8");
    assert.ok(
      !toolSource.includes("nextvo_zenitsu_decide_approval"),
      `${file} must not reach the approval decision RPC`,
    );
  }
});

// -------------------------------------------------------------------------------------
// The page's failure states are real states
// -------------------------------------------------------------------------------------

test("a browser without speech recognition is told so, and can still type", () => {
  const page = callPage();
  assert.match(page, /speechSupport === "no"/);
  assert.match(page, /no speech recognition/i);
  assert.match(page, /Type instead/);
});

test("a refused microphone is surfaced, not silently dead", () => {
  // Stage 7 replaced the single `micDenied` boolean with a classified failure, because
  // "refused", "no device" and "in use elsewhere" need different advice. The requirement
  // here is unchanged: the situation must be visible.
  const page = callPage();
  assert.match(page, /micFailure/);
  assert.match(page, /micPermission/);
  assert.match(page, /getUserMedia/, "permission is requested explicitly");
});

test("leaving the page closes the session", () => {
  const page = callPage();
  // A session left open is a session that keeps billing.
  assert.match(page, /keepalive: true/);
  assert.match(page, /reason: "network"/);
});

test("the session routes are admin-only", () => {
  assert.match(sessionRoute(), /requireAdmin/);
  assert.match(turnRoute(), /requireAdmin/);
});

test("feature detection is done at runtime, not assumed", () => {
  // Server-side there is no window, so the helper must say so rather than throw.
  assert.equal(speechRecognitionFeature(), null);
});

test("the call page shows the server's own reason when audio is off", () => {
  const page = callPage();

  // The turn route returns `voice: { generated: false, reason }` with a specific cause —
  // "FISH_API_KEY is not set" and "the provider rejected the key" are different problems
  // with different fixes. The page used to discard the reason and print a guess, so an
  // invalid key was reported as "no voice configured", which sends the owner looking in
  // the wrong place.
  assert.match(page, /voiceReason/, "the reason must be kept, not dropped");
  assert.match(page, /payload\.voice\?\.reason/, "taken from the turn response");
  assert.match(page, /Audio replies are off\{voiceReason \? `: \$\{voiceReason\}` : ""\}/);

  // And the old guess must be gone.
  assert.ok(!/no voice configured or the provider declined/.test(page), "a fixed guess is not a diagnosis");
});
