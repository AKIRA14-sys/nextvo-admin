import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  classifyMicError,
  describeDevice,
  micAdvice,
  readPermissionState,
  requestMicrophone,
  type MicEnvironment,
} from "../src/lib/microphone";

/**
 * STEP 7 — microphone permission handling.
 *
 * The requirement is that permission is handled properly, and the interesting word is
 * "properly". The naive implementation catches one error and shows one message, which
 * makes six different situations look identical — including two where the advice a person
 * needs is opposite: "allow it in settings" and "close the other app".
 *
 * These tests are about that mapping. Every case below is a distinct thing the browser can
 * say, and each must produce a distinct, actionable answer.
 */

const DOM_EXCEPTION = (name: string) => Object.assign(new Error(name), { name });

function env(overrides: Partial<MicEnvironment> = {}): MicEnvironment {
  return {
    hasGetUserMedia: true,
    isSecureContext: true,
    request: async () => ({ label: "Built-in Microphone" }),
    ...overrides,
  };
}

// -------------------------------------------------------------------------------------
// Each failure is its own situation
// -------------------------------------------------------------------------------------

test("a blocked microphone is not described as a retryable error", () => {
  const failure = classifyMicError(DOM_EXCEPTION("NotAllowedError"));
  assert.equal(failure.kind, "denied");
  assert.equal(failure.recoverable, false, "the browser will not prompt again, so a retry button would lie");
  assert.match(failure.message, /site settings/i, "and it says where to change it");
});

test("a security error is treated as a refusal, not a mystery", () => {
  assert.equal(classifyMicError(DOM_EXCEPTION("SecurityError")).kind, "denied");
});

test("no microphone is a different problem from a blocked one", () => {
  const failure = classifyMicError(DOM_EXCEPTION("NotFoundError"));
  assert.equal(failure.kind, "no-device");
  assert.match(failure.message, /No microphone was found/i);
  assert.ok(!/settings/i.test(failure.message), "changing permissions cannot conjure a device");
});

test("a device held by another app is described as recoverable", () => {
  const failure = classifyMicError(DOM_EXCEPTION("NotReadableError"));
  assert.equal(failure.kind, "busy");
  assert.equal(failure.recoverable, true);
  assert.match(failure.message, /another application/i, "the fix is to close it, which the user can do");
});

test("an aborted capture is treated as busy rather than as a refusal", () => {
  assert.equal(classifyMicError(DOM_EXCEPTION("AbortError")).kind, "busy");
});

test("an unrecognised error is reported honestly as unknown, and is retryable", () => {
  const failure = classifyMicError(new Error("something odd"));
  assert.equal(failure.kind, "unknown");
  assert.equal(failure.recoverable, true);
  assert.match(failure.message, /type your question instead/i, "there is always a way to continue");
});

// -------------------------------------------------------------------------------------
// The request path
// -------------------------------------------------------------------------------------

test("a granted request returns the device label", async () => {
  const state = await requestMicrophone(env());
  assert.equal(state.ok, true);
  if (state.ok) {
    assert.equal(state.permission, "granted");
    assert.equal(state.label, "Built-in Microphone");
  }
});

test("a refused request reports denied and keeps the permission state", async () => {
  const state = await requestMicrophone(
    env({
      request: async () => {
        throw DOM_EXCEPTION("NotAllowedError");
      },
    }),
  );
  assert.equal(state.ok, false);
  if (!state.ok) {
    assert.equal(state.permission, "denied");
    assert.equal(state.failure.kind, "denied");
  }
});

test("an insecure page says so instead of blaming the user", async () => {
  // getUserMedia does not exist over plain HTTP, and "unavailable" is the wrong thing to
  // tell someone who simply needs the https URL.
  const state = await requestMicrophone(env({ hasGetUserMedia: false, isSecureContext: false }));
  assert.equal(state.ok, false);
  if (!state.ok) {
    assert.equal(state.failure.kind, "insecure");
    assert.match(state.failure.message, /secure/i);
  }
});

test("a browser without the API is unsupported, which is not the same as insecure", async () => {
  const state = await requestMicrophone(env({ hasGetUserMedia: false, isSecureContext: true }));
  assert.equal(state.ok, false);
  if (!state.ok) assert.equal(state.failure.kind, "unsupported");
});

test("the request is never attempted when the API is missing", async () => {
  let called = false;
  await requestMicrophone(
    env({
      hasGetUserMedia: false,
      request: async () => {
        called = true;
        return { label: null };
      },
    }),
  );
  assert.equal(called, false, "calling a missing API would throw a TypeError instead of a useful message");
});

// -------------------------------------------------------------------------------------
// Reading permission ahead of time
// -------------------------------------------------------------------------------------

test("an already-denied permission is readable before the call starts", async () => {
  assert.equal(await readPermissionState({ queryPermission: async () => "denied" }), "denied");
  assert.equal(await readPermissionState({ queryPermission: async () => "granted" }), "granted");
  assert.equal(await readPermissionState({ queryPermission: async () => "prompt" }), "prompt");
});

test("a browser without the Permissions API reports unknown rather than guessing", async () => {
  assert.equal(await readPermissionState({}), "unknown");
});

test("a Permissions API that throws is not an error", async () => {
  // Firefox rejected the 'microphone' descriptor for years; that must not break the page.
  const state = await readPermissionState({
    queryPermission: async () => {
      throw new Error("TypeError: 'microphone' is not a valid PermissionName");
    },
  });
  assert.equal(state, "unknown");
});

test("an unexpected permission value is not trusted", async () => {
  assert.equal(await readPermissionState({ queryPermission: async () => "maybe" }), "unknown");
});

// -------------------------------------------------------------------------------------
// What the owner is told
// -------------------------------------------------------------------------------------

test("a blocked permission is warned about before the button is pressed", () => {
  const advice = micAdvice("denied");
  assert.equal(advice.level, "warning");
  assert.match(advice.text, /blocked/i);
  assert.match(advice.text, /typing works now/i, "and the fallback is offered immediately");
});

test("a first-time prompt is announced, not sprung", () => {
  const advice = micAdvice("prompt");
  assert.equal(advice.level, "info");
  assert.match(advice.text, /will ask/i);
});

test("a granted permission needs no advice", () => {
  assert.equal(micAdvice("granted").text, "");
  assert.equal(micAdvice("unknown").level, "none");
});

test("an unlabelled device is described, never shown blank", () => {
  // Device labels are empty until permission is granted, so "" is the common case.
  assert.equal(describeDevice(null), "Default microphone");
  assert.equal(describeDevice("   "), "Default microphone");
  assert.equal(describeDevice("USB Mic"), "USB Mic");
});

// -------------------------------------------------------------------------------------
// The page uses all of it
// -------------------------------------------------------------------------------------

const callPage = () =>
  readFileSync(join(process.cwd(), "src", "app", "(admin)", "zenitsu", "call", "page.tsx"), "utf8");

test("the call page uses the classifier rather than its own try/catch", () => {
  const source = callPage();
  assert.match(source, /requestMicrophone/);
  assert.match(source, /readPermissionState/, "permission is read before the call, not only after a failure");
  assert.match(source, /micAdvice/);
});

test("a retry button appears only when retrying can work", () => {
  const source = callPage();
  assert.match(source, /micFailure\.recoverable &&/, "an unrecoverable failure must not offer a retry");
});

test("the audio stream is released after permission is granted", () => {
  const source = callPage();
  assert.match(
    source,
    /getTracks\(\)\.forEach/,
    "holding the device open would light the recording indicator for nothing",
  );
  assert.match(source, /track\.stop\(\)/);
});

test("speech recognition refusal is handled separately from microphone capture", () => {
  // Chrome treats these as two permissions; a failure in one does not imply the other.
  //
  // The classification now lives in the recognition controller rather than the page, so
  // the page stays a view and this behaviour can be unit-tested. The page's job is only to
  // turn a fatal error into the on-screen microphone failure.
  const controller = readFileSync(join(process.cwd(), "src", "lib", "call-recognition.ts"), "utf8");
  assert.match(controller, /service-not-allowed/);
  assert.match(controller, /not-allowed/);
  assert.match(controller, /Speech recognition is blocked/);

  const page = callPage();
  assert.match(page, /failure\.fatal/, "a fatal error becomes a visible microphone failure");
  assert.match(page, /setMicFailure/);
});
