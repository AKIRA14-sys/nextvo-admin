/**
 * Renders the real IncomingCallHost into a live jsdom document and reads the result back.
 *
 * The bundle is CJS and loaded in-process, so React's reconciler sees the same globals that
 * jsdom installed. An IIFE evaluated in a separate realm made createRoot return without
 * rendering and without an error, which is the kind of silence that wastes an afternoon.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import { ensureBundle } from "./ensure-bundle.mjs";

const out = join(process.cwd(), "scripts", "preview", "out");

const dom = new JSDOM(
  `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>`,
  {
    pretendToBeVisual: true,
    url: "http://localhost/zenitsu",
  },
);

const { window } = dom;

// Install the browser globals React and the component read.
globalThis.window = window;
globalThis.document = window.document;
// Node 22 defines navigator as a getter-only property; defineProperty is the way in.
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true, writable: true });
globalThis.HTMLElement = window.HTMLElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const actions = [];
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes("/ring") && init?.method === "POST") {
    actions.push(JSON.parse(String(init.body)).action);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (url.includes("/ring")) {
    return new Response(
      JSON.stringify({
        call: {
          id: "11111111-1111-4111-8111-111111111111",
          status: "ringing",
          ring_reason: "New product published: NEXTVO Kettle",
          opening_message:
            "Sir, a new product has just been published on the NEXTVO storefront: NEXTVO Kettle. I wanted to keep you informed.",
          started_at: new Date().toISOString(),
          ring_expires_at: new Date(Date.now() + 45_000).toISOString(),
          product_name: "NEXTVO Kettle",
        },
      }),
      { status: 200 },
    );
  }
  return new Response("{}", { status: 200 });
};
window.fetch = globalThis.fetch;

// Audio is attempted by the ringtone hook; a stub is enough and keeps jsdom quiet.
window.AudioContext = class {
  constructor() {
    this.state = "running";
    this.currentTime = 0;
    this.destination = {};
  }
  createGain() {
    return { gain: { value: 0 }, connect() {} };
  }
  createOscillator() {
    return { type: "", frequency: { value: 0 }, connect() {}, start() {}, stop() {} };
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
};

// Load the CJS bundle against the globals above.
const require = createRequire(import.meta.url);
const bundlePath = ensureBundle();
delete require.cache?.[bundlePath];
require(bundlePath);

// Let the effect's fetch resolve and React commit.
for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

const root = window.document.getElementById("root");
const html = root.innerHTML;
const text = (window.document.body.textContent ?? "").replace(/\s+/g, " ").trim();

writeFileSync(join(out, "rendered-dom.html"), html);
writeFileSync(join(out, "rendered-text.txt"), text);

console.log("DOM length:", html.length);
console.log("--- rendered text ---");
console.log(text.slice(0, 420));
console.log("--- checks ---");

const checks = [
  ["dialog with aria-label", html.includes('aria-label="Incoming call from Zenitsu"')],
  ["role=dialog, aria-modal", html.includes('role="dialog"') && html.includes('aria-modal="true"')],
  ["ZENITSU name", text.includes("ZENITSU")],
  ["INCOMING VOICE CALL", text.includes("INCOMING VOICE CALL")],
  ["reason names the product", text.includes("New product published: NEXTVO Kettle")],
  ["opening sentence shown", text.includes("Sir, a new product has just been published")],
  ["green Answer button", html.includes('aria-label="Answer call"')],
  ["red Decline button", html.includes('aria-label="Decline call"')],
  ["labels beneath buttons", text.includes("Answer") && text.includes("Decline")],
  // The avatar is now the owner's portrait, not the letter "Z" it used to be. next/image
  // does not render a plain <img> under esbuild, so the check is that the letter placeholder
  // is gone — the src path is asserted in the source-level tests, where it is visible.
  ["avatar is not the Z placeholder", !html.includes(">Z<")],
  ["disclosure line", text.includes("No microphone is requested")],
];

let failures = 0;
for (const [label, ok] of checks) {
  if (!ok) failures += 1;
  console.log(` ${ok ? "PASS" : "FAIL"}  ${label}`);
}
console.log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
