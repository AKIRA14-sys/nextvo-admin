/**
 * Shared mounting for the overlay preview scripts.
 *
 * Each case runs in its own process: the component polls on an interval and keeps the event
 * loop alive, so mounting twice in one process leaves the first instance running and the
 * second never commits. One process per case is the simple honest fix.
 */
import { createRequire } from "node:module";
import { JSDOM, VirtualConsole } from "jsdom";
import { ensureBundle } from "./ensure-bundle.mjs";

export async function mountOverlay() {
  const navigate = { to: null, attempted: false };

  // jsdom reports an attempted cross-document navigation as a "not implemented" error on
  // the virtual console. That error is the only observable trace of `location.assign`:
  // the property itself is own, non-writable, on a non-configurable `window.location`, so
  // it cannot be replaced and the destination cannot be read. Capture the attempt, and
  // let the source-level test assert the URL.
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => {
    if (String(error?.message).includes("navigation to another Document")) {
      navigate.attempted = true;
    }
  });

  const dom = new JSDOM(
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>`,
    { pretendToBeVisual: true, url: "http://localhost/zenitsu", virtualConsole },
  );
  const { window } = dom;

  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true, writable: true });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Element = window.Element;
  globalThis.Node = window.Node;
  globalThis.Event = window.Event;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const seen = [];

  const fakeFetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/ring") && init?.method === "POST") {
      seen.push(JSON.parse(String(init.body)).action);
      return new Response(
        JSON.stringify({
          ok: true,
          call: { id: "11111111-1111-4111-8111-111111111111", status: "connecting", openingMessage: "Sir…" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/ring")) {
      return new Response(
        JSON.stringify({
          call: {
            id: "11111111-1111-4111-8111-111111111111",
            status: "ringing",
            ring_reason: "New product published: NEXTVO Kettle",
            opening_message: "Sir, a new product has just been published on the NEXTVO storefront.",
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

  globalThis.fetch = fakeFetch;
  window.fetch = fakeFetch;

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

  const require = createRequire(import.meta.url);
  require(ensureBundle());

  for (let i = 0; i < 15; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return { window, seen, navigate };
}

export function clickButton(window, label) {
  const button = window.document.querySelector(`[aria-label="${label}"]`);
  if (!button) throw new Error(`button not found: ${label}`);
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
}

export async function settle(rounds = 15) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
}
