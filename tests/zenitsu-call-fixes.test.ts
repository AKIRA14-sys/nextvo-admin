/**
 * The two call bugs, held in place.
 *
 * Both of these shipped broken and both looked fine from the outside.
 *
 * 1. The voice. The turn route passed the configured voice *id* into an argument that
 *    expects the *name of an environment variable*. The lookup asked for a variable named
 *    after the id, found nothing, and sent the request with no voice reference at all — so
 *    the call failed to speak even though the owner had configured a voice. Nothing threw:
 *    a null reference id is a valid request that simply has no voice attached.
 *
 * 2. The microphone button. It only unmuted and resumed. When no controller existed —
 *    every call where the mic had never started — it did nothing at all, and the only way
 *    to reach Zenitsu was typing. The tests drive the real page and then press the button.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readFishConfig } from "../src/lib/server/voice/fish";

const ROOT = path.resolve(import.meta.dirname, "..");

test("a voice id passed as the reference is actually used", () => {
  const config = readFishConfig(
    { FISH_API_KEY: "k", FISH_VOICE_ID_ZENITSU: "env-voice" } as unknown as NodeJS.ProcessEnv,
    "FISH_VOICE_ID_ZENITSU",
    "configured-voice",
  );

  assert.ok(config, "the provider is configured");
  assert.equal(config?.referenceId, "configured-voice", "the configured voice wins");
});

test("without an explicit id the environment variable is still read", () => {
  const config = readFishConfig(
    { FISH_API_KEY: "k", FISH_VOICE_ID_ZENITSU: "env-voice" } as unknown as NodeJS.ProcessEnv,
    "FISH_VOICE_ID_ZENITSU",
  );
  assert.equal(config?.referenceId, "env-voice");
});

test("an empty or blank id never becomes a voice", () => {
  const env = { FISH_API_KEY: "k", FISH_VOICE_ID_ZENITSU: "env-voice" } as unknown as NodeJS.ProcessEnv;
  assert.equal(readFishConfig(env, "FISH_VOICE_ID_ZENITSU", "   ")?.referenceId, "env-voice");
  assert.equal(readFishConfig(env, "FISH_VOICE_ID_ZENITSU", null)?.referenceId, "env-voice");
});

test("the turn route never passes a voice id where a variable name belongs", () => {
  const source = fs.readFileSync(path.join(ROOT, "src/app/api/zenitsu/call/turn/route.ts"), "utf8");

  // The broken call looked like: readFishConfig(process.env, settings.voiceId || voiceForCall())
  // A second argument that is not a string literal is the bug coming back.
  const calls = [...source.matchAll(/readFishConfig\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(calls.length > 0, "the route reads the voice configuration");

  for (const args of calls) {
    const parts = args.split(",").map((part) => part.trim());
    assert.match(
      parts[1] ?? "",
      /^["'][A-Z0-9_]+["']$/,
      `the second argument must be an environment variable name, got: ${parts[1]}`,
    );
  }
});

test("the call screen asks the speak route for the call voice, not the chat voice", () => {
  const page = fs.readFileSync(path.join(ROOT, "src/app/(admin)/zenitsu/call/page.tsx"), "utf8");
  assert.match(page, /surface:\s*"call"/, "call speech is marked as a call");

  const speakRoute = fs.readFileSync(path.join(ROOT, "src/app/api/zenitsu/speak/route.ts"), "utf8");
  assert.match(speakRoute, /surface/, "the speak route accepts the surface");
  assert.match(speakRoute, /loadZenitsuSettings/, "and resolves the configured voice server-side");
});

test("chat speech is untouched by the call voice", () => {
  const page = fs.readFileSync(path.join(ROOT, "src/app/(admin)/zenitsu/page.tsx"), "utf8");
  assert.doesNotMatch(page, /surface:\s*"call"/, "the chat page does not ask for the call voice");
});

// ---------------------------------------------------------------------------------------
// The microphone button
// ---------------------------------------------------------------------------------------
// The button's behaviour is exercised for real in scripts/preview/call-turn.mjs, which
// builds and drives the actual page. These assertions guard the source shape so the old
// body cannot quietly come back.

test("the mic button knows how to start a controller, not only resume one", () => {
  const page = fs.readFileSync(path.join(ROOT, "src/app/(admin)/zenitsu/call/page.tsx"), "utf8");

  // The old body was `setMicMuted(false); controllerRef.current?.resume();` — the optional
  // call meant that with no controller it silently did nothing.
  assert.doesNotMatch(
    page,
    /const startListening = useCallback\(\(\) => \{[^}]*controllerRef\.current\?\.resume\(\)/,
    "startListening must not be a bare optional resume",
  );
  assert.match(page, /startRecognition\(\)/, "it can build and start the controller");
  assert.match(page, /controller\.unmute\(\)/, "and it can lift a mute");
});

test("the controller can be unmuted, since mute was otherwise permanent", () => {
  const source = fs.readFileSync(path.join(ROOT, "src/lib/call-recognition.ts"), "utf8");
  assert.match(source, /unmute: \(\) => void/, "unmute is part of the contract");
  assert.match(source, /unmute\(\)\s*\{/, "and is implemented");
});
