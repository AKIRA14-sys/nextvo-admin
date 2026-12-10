/**
 * Drives one complete conversation cycle through the real call screen.
 *
 * Started → microphone listening → owner speaks → transcript submitted once → Zenitsu
 * replies → its own audio plays → microphone resumes. Every assertion is on a recorded
 * side effect of the shipping component, not on a stub.
 *
 * Run in its own process: the page holds timers, and mounting twice in one process leaves
 * the first instance running.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const root = process.cwd();
const outDir = join(root, "scripts", "preview", "out");
mkdirSync(outDir, { recursive: true });

// Build the call page the same way the overlay preview is built: the real component,
// bundled for jsdom, no hand-written mock-up.
const BUNDLE = join(outDir, "call.bundle.js");
execFileSync(process.execPath, [join(root, "scripts", "preview", "build-call.mjs")], {
  cwd: root,
  encoding: "utf8",
});

const dom = new JSDOM(
  `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>`,
  { pretendToBeVisual: true, url: "http://localhost/zenitsu/call" },
);
const { window } = dom;

globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true, writable: true });
globalThis.HTMLElement = window.HTMLElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.HTMLMediaElement = window.HTMLMediaElement;
// The bundle refers to HTMLMediaElement unqualified, which resolves against the global
// scope — so jsdom's class must be installed there before the bundle is required, or the
// play/pause spies land on a different prototype than the element being played.
globalThis.Response = window.Response ?? Response;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
try {
  require(BUNDLE);
} catch (error) {
  console.log("BUNDLE ERROR:", error.message.slice(0, 300));
  if (error.stack) console.log(error.stack.split("\n").slice(0, 6).join("\n"));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (ms = 120) => {
  await wait(ms);
};

const recorder = window.__recorder;
const Speech = window.__speech;

function buttonByText(text) {
  return [...window.document.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
}

async function click(text) {
  const button = buttonByText(text);
  if (!button) {
    const available = [...window.document.querySelectorAll("button")].map((b) => b.textContent?.trim());
    throw new Error(`no button "${text}" — available: ${available.join(" | ")}`);
  }
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await settle(200);
}

const checks = [];
const check = (name, condition, detail = "") => checks.push({ name, ok: Boolean(condition), detail });

// ---------------------------------------------------------------------------------------
// Start the call
// ---------------------------------------------------------------------------------------
await settle(600);
console.log("plays:", recorder.plays.length);
await click("Start call");
await settle(600);

check(
  "the call started and the microphone session was opened",
  Speech.instances.length === 1 && Speech.instances[0].started,
  `instances=${Speech.instances.length}`,
);

check("audio was unlocked inside the Start call gesture", recorder.plays.length >= 1, `plays=${recorder.plays.length}`);

check(
  "no Speak/Listen button is needed — listening began on its own",
  Boolean(buttonByText("Listening")),
  [...window.document.querySelectorAll("button")].map((b) => b.textContent?.trim()).join(" | "),
);

// ---------------------------------------------------------------------------------------
// Test B: the owner speaks, and Zenitsu answers aloud without any further tap
// ---------------------------------------------------------------------------------------
const beforeTurnRequests = recorder.requests.length;
// Guarded: if the microphone never started, that is a failed check below rather than a
// crash, so the report names the missing behaviour instead of throwing a TypeError.
if (Speech.instances[0]) {
  Speech.instances[0].say("Zenitsu, can you hear me?");
}
await settle(500);

const turnRequests = recorder.requests
  .slice(beforeTurnRequests)
  .filter((entry) => entry.url.includes("/api/zenitsu/call/turn"));

check("the utterance was submitted exactly once", turnRequests.length === 1, `count=${turnRequests.length}`);
check(
  "the submitted text is what was said",
  String(turnRequests[0]?.body?.text ?? "") === "Zenitsu, can you hear me?",
  JSON.stringify(turnRequests[0]?.body),
);

const reply = ButtonTextSafe();
function ButtonTextSafe() {
  return window.document.body.textContent ?? "";
}

check("the reply appears as text", reply.includes("I can hear you clearly"), reply.slice(0, 120));

const playsAfterReply = recorder.plays.length;
check("the reply was spoken aloud with no Listen press", playsAfterReply >= 2, `plays=${playsAfterReply}`);

// The bug this replaces: the turn returns its own audio, and the page asked the speak
// route for a second copy. Both "work", so only counting the requests catches it — and the
// second copy is a second provider call, billed, in a voice that may not match.
const speakRequests = recorder.requests.filter((entry) => entry.url.includes("/api/zenitsu/speak"));
check(
  "the reply was spoken from the turn's own audio, not synthesised twice",
  speakRequests.length === 0,
  `speak-route calls=${speakRequests.length}`,
);

check(
  "the microphone was closed while the audio played",
  recorder.requests.some((entry) => entry.url === "__recognition_open_during_play=false"),
  recorder.requests
    .filter((entry) => entry.url.startsWith("__recognition"))
    .map((entry) => entry.url)
    .join(","),
);

// ---------------------------------------------------------------------------------------
// Test C: the microphone came back on its own for the next sentence
// ---------------------------------------------------------------------------------------
await settle(400);
const instance = Speech.instances.at(-1);
check(
  "a recognition session is open again after the reply",
  Boolean(instance?.started),
  `started=${instance?.started}`,
);

const beforeSecond = recorder.requests.length;
instance?.say("What were today's sales?");
await settle(500);
const secondTurn = recorder.requests
  .slice(beforeSecond)
  .filter((entry) => entry.url.includes("/api/zenitsu/call/turn"));

check("the second sentence was captured", secondTurn.length === 1, `count=${secondTurn.length}`);
check(
  "and submitted as a separate turn",
  String(secondTurn[0]?.body?.text ?? "") === "What were today's sales?",
  JSON.stringify(secondTurn[0]?.body),
);

// ---------------------------------------------------------------------------------------
// Test G2: the microphone button genuinely restarts listening
// ---------------------------------------------------------------------------------------
// The bug: the button only called resume(), so when no controller existed it did nothing
// and the owner could only type. Pressing it must produce a live, started recognizer.
const instancesBeforeMic = Speech.instances.length;
if (buttonByText("Mic off") || buttonByText("Listening")) {
  await click(buttonByText("Mic off") ? "Mic off" : "Listening"); // mute
  await settle(150);
  const muted = buttonByText("Mic off");
  check("muting turns the button into Mic off", Boolean(muted), String(Boolean(muted)));
  if (muted) {
    await click("Mic off"); // this is the press that used to do nothing
    await settle(300);
  }
}
const startedAfterPress = Speech.instances.some((instance) => instance.started);
check(
  "pressing the mic button restarts listening",
  startedAfterPress,
  `instances=${Speech.instances.length} (was ${instancesBeforeMic}), started=${Speech.instances
    .map((i) => i.started)
    .join(",")}`,
);

// ---------------------------------------------------------------------------------------
// Test H: End call
// ---------------------------------------------------------------------------------------
if (buttonByText("End call")) {
  await click("End call");
}
await settle(300);

const endRequest = recorder.requests.find(
  (entry) => entry.url.endsWith("/api/zenitsu/call") && entry.method === "PATCH",
);
check("the session was ended on the server", Boolean(endRequest), JSON.stringify(endRequest?.body ?? null));
check(
  "recognition was stopped",
  Speech.instances.every((instance) => !instance.started),
  Speech.instances.map((instance) => instance.started).join(","),
);

// ---------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------
let failures = 0;
for (const entry of checks) {
  if (!entry.ok) failures += 1;
  console.log(`${entry.ok ? " PASS " : " FAIL "} ${entry.name}${entry.ok ? "" : `  (${entry.detail})`}`);
}

console.log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
