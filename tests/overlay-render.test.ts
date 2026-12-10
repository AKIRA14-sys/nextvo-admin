import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * The overlay, rendered rather than grepped.
 *
 * Every other test in this repository reads source. This one builds the real
 * `IncomingCallHost` with esbuild, mounts it in jsdom, and asserts on the DOM that results —
 * because "the string appears in the file" and "the screen shows the string" are different
 * claims, and only one of them is what the owner experiences.
 *
 * The environment had no browser: Playwright's CDN and the Debian mirrors are both blocked
 * from this sandbox. esbuild + jsdom run entirely on the npm registry, which is reachable,
 * and they render the genuine component rather than a hand-written mock-up.
 */

const OUT = join(process.cwd(), "scripts", "preview", "out");
const node = (script: string) =>
  execFileSync(process.execPath, [join(process.cwd(), "scripts", "preview", script)], {
    encoding: "utf8",
    timeout: 120_000,
  });

test("the overlay renders its content into the DOM", () => {
  // Builds and renders in one go; render.mjs exits non-zero if any check fails, so a
  // failure here names the check in the assertion message.
  const output = execFileSync(process.execPath, [join(process.cwd(), "scripts", "preview", "render.mjs")], {
    encoding: "utf8",
    timeout: 120_000,
  });

  for (const expected of [
    "PASS  dialog with aria-label",
    "PASS  role=dialog, aria-modal",
    "PASS  ZENITSU name",
    "PASS  INCOMING VOICE CALL",
    "PASS  reason names the product",
    "PASS  opening sentence shown",
    "PASS  green Answer button",
    "PASS  red Decline button",
    "PASS  labels beneath buttons",
    "PASS  avatar is not the Z placeholder",
    "PASS  disclosure line",
  ]) {
    assert.ok(output.includes(expected), `missing: ${expected}\n${output}`);
  }
  assert.match(output, /ALL CHECKS PASSED/);
});

test("the rendered DOM actually contains the buttons, not just the words", () => {
  // The text could appear in a paragraph about buttons. The aria-labels cannot.
  const html = readFileSync(join(OUT, "rendered-dom.html"), "utf8");
  assert.match(html, /aria-label="Answer call"/);
  assert.match(html, /aria-label="Decline call"/);
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
});

test("declining posts the action and dismisses the card", () => {
  const output = node("click-decline.mjs");
  assert.match(output, /posted=\["decline"\]/);
  assert.match(output, /dismissed=true/, "a red button that only hides the card would be a lie");
});

test("answering hands off to the call screen without answering it here", () => {
  // The click runs against the real component. It must navigate and must post nothing:
  // a POST here is the double-answer bug, because the call screen is the single writer
  // that owns ringing -> connecting.
  const output = node("click-answer.mjs");

  assert.match(output, /posted=\[\]/, `the overlay must not post an answer\n${output}`);
  assert.ok(!output.includes('"answer"'), `no answer action may be sent\n${output}`);
  assert.match(output, /navigated=true/, `the hand-off must actually be attempted\n${output}`);

  // jsdom cannot follow the navigation, so the destination is asserted in source. Keeping
  // that assertion adjacent makes the pair easy to find: behaviour here, URL there.
  const source = readFileSync(join(process.cwd(), "src", "components", "IncomingCallHost.tsx"), "utf8");
  assert.match(source, /location\.assign\(`\/zenitsu\/call\?accept=\$\{call\.id\}`\)/);
});

test("no microphone is requested while the overlay is merely ringing", () => {
  // The bundle is the real component; if it called getUserMedia, the call would appear here.
  const bundle = readFileSync(join(OUT, "overlay.bundle.js"), "utf8");
  assert.ok(!bundle.includes("getUserMedia"), "requesting a microphone while ringing is the thing this avoids");
});

test("the standalone preview is generated from the real render", () => {
  // The HTML is a build artifact, not a checked-in file: a committed copy drifts, and
  // prettier reflows it until it no longer contains the render verbatim. So the generator is
  // run here and its output checked in-session.
  node("emit-html.mjs");

  const emitted = readFileSync(join(OUT, "incoming-call-overlay.html"), "utf8");
  const rendered = readFileSync(join(OUT, "rendered-dom.html"), "utf8");

  assert.ok(emitted.includes(rendered.trim()), "the preview must contain the real render verbatim");
  assert.match(emitted, /@keyframes nextvo-ring/, "and the real animation");
  assert.match(emitted, /aria-label="Answer call"/, "and the real buttons");
});

test("the committed screenshot exists and is a real image", () => {
  // The PNG is the artefact people actually look at, so it is checked in — and checked.
  const png = readFileSync(join(process.cwd(), "docs", "preview", "incoming-call-overlay.png"));
  assert.ok(png.length > 10_000, "a real 900x1200 render, not a placeholder");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
});
