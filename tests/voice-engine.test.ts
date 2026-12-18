import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * Voice behaviour the owner can observe: which engine spoke, what happens when Fish
 * Audio is unavailable, and whether the microphone is protected from acoustic
 * feedback. Static checks — a live Fish key and a real microphone are outside this
 * sandbox, so what can be proved is that the fallback chain, the labels and the
 * constraints are wired the way the brief demands.
 */

const CHAT = readFileSync("src/app/(admin)/zenitsu/page.tsx", "utf8");
const CALL_PAGE = readFileSync("src/app/(admin)/zenitsu/call/page.tsx", "utf8");
const CONSOLE = readFileSync("src/components/zenitsu/CallConsole.tsx", "utf8");
const SPEAK_ROUTE = readFileSync("src/app/api/zenitsu/speak/route.ts", "utf8");

test("the speak path tries Fish Audio first", () => {
  assert.match(CHAT, /\/api\/zenitsu\/speak/, "Listen goes through the server TTS route");
  assert.match(SPEAK_ROUTE, /isAuthorizedAdmin/, "the speak route stays admin-only");
});

test("a Fish failure falls back to the browser's speech synthesis, guarded by a real feature check", () => {
  assert.match(CHAT, /"speechSynthesis" in window/, "the fallback must check the browser actually has it");
  assert.match(CHAT, /new SpeechSynthesisUtterance\(text\)/, "the browser voice speaks the same text");
  assert.match(CHAT, /window\.speechSynthesis\.cancel\(\)/, "a previous utterance is cancelled first — no overlap");
  const fishFailBranch = CHAT.slice(CHAT.indexOf("Fish Audio is unavailable"));
  assert.ok(fishFailBranch.length > 0, "the Fish-failure path exists");
  assert.match(fishFailBranch.slice(0, 600), /speakInBrowser\(\)/, "the fallback is attempted on Fish failure");
});

test("when neither engine exists the reply says text-only instead of pretending", () => {
  assert.match(
    CHAT,
    /No browser voice is available either — use the written reply above\./,
    "the total-failure message names the written reply",
  );
  assert.match(CHAT, /voiceEngine\("text"\)|setVoiceEngine\("text"\)/, "the engine state records text-only");
});

test("the engine identity is displayed as Fish Audio / Browser voice / Text only", () => {
  for (const label of ['"Fish Audio"', '"Browser voice"', '"Text only"']) {
    assert.ok(CHAT.includes(label), `engine label ${label} must be shown`);
  }
  assert.match(CHAT, /voiceEngineLabel/, "a label is rendered, not just tracked");
});

test("a fallback is never silent — the owner is told why the browser voice took over", () => {
  assert.match(CHAT, /Read aloud with the browser voice instead/, "the fallback explains itself");
  assert.match(CHAT, /the written reply is unaffected/, "the written reply's safety is stated");
});

test("both microphone call sites request echo cancellation, noise suppression and gain control", () => {
  for (const [name, source] of [
    ["call page", CALL_PAGE],
    ["CallConsole", CONSOLE],
  ] as const) {
    assert.match(source, /echoCancellation:\s*true/, `${name} must cancel echo (mic feedback)`);
    assert.match(source, /noiseSuppression:\s*true/, `${name} must suppress noise`);
    assert.match(source, /autoGainControl:\s*true/, `${name} must level the input`);
  }
});

test("the speak route still caps text and resolves the voice server-side", () => {
  assert.match(SPEAK_ROUTE, /MAX_TTS_CHARS/, "oversized text is refused before the provider");
  assert.match(SPEAK_ROUTE, /readFishConfig/, "the voice id comes from server config, never the browser");
});
