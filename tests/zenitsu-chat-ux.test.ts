import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * Chat controls the owner relies on: Stop must actually abort the stream, Copy must
 * use the clipboard API, Retry must re-ask without duplicating the user's bubble, and
 * a stop must never be dressed up as a server failure (or vice versa).
 *
 * Static checks against the page source — the chat page needs a live Supabase session
 * and a provider key to render, so an end-to-end run here would be pretending.
 */

const PAGE = readFileSync("src/app/(admin)/zenitsu/page.tsx", "utf8");

test("Stop aborts the in-flight answer through an AbortController wired to fetch", () => {
  assert.match(PAGE, /abortRef\s*=\s*useRef<AbortController \| null>\(null\)/, "an abort handle must exist");
  assert.match(PAGE, /signal:\s*controller\.signal/, "the chat fetch must receive the abort signal");
  assert.match(PAGE, /abortRef\.current\?\.abort\(\)/, "a Stop button must call abort");
});

test("an owner stop is labelled as a stop, never as a server failure", () => {
  assert.match(PAGE, /name === "AbortError"/, "the abort must be recognised by name");
  // The AbortError branch must set stopped, not failed, and must not raise the
  // generic "could not reach the server" error.
  const abortBranch = PAGE.slice(PAGE.indexOf('name === "AbortError"'));
  assert.match(abortBranch.slice(0, 900), /stopped:\s*true/, "the turn must be marked stopped");
  assert.match(abortBranch.slice(0, 900), /Stopped by you\./, "the owner must be told who stopped it");
  assert.ok(
    !abortBranch.slice(0, 400).includes("Could not reach the server"),
    "a stop must not be reported as a connectivity failure",
  );
  assert.match(
    PAGE,
    /content:\s*next\[index\]\.content \|\| "Stopped before an answer arrived\."/,
    "an empty stop still shows words, not a blank bubble",
  );
});

test("the stream-end path checks the abort signal before calling the turn a failure", () => {
  const idx = PAGE.indexOf("The answer stopped part-way through. Nothing was changed.");
  assert.ok(idx > 0, "the honest stream-end message exists");
  const guard = PAGE.lastIndexOf("controller.signal.aborted");
  assert.ok(guard > 0, "the stream-end path must check the abort signal");
  assert.ok(guard < idx, "an owner stop must be handled before the failure wording");
});

test("Copy uses the clipboard and reports success or a blocked clipboard honestly", () => {
  assert.match(PAGE, /navigator\.clipboard\s*\.writeText/, "Copy must use the clipboard API");
  assert.match(PAGE, /Could not copy — your browser blocked clipboard access\./, "a blocked clipboard must say so");
  assert.match(PAGE, /Copied/, "a successful copy must confirm");
});

test("Retry re-asks the last user message without duplicating the user's bubble", () => {
  assert.match(PAGE, /keepUser:\s*true/, "a retry must keep the existing user bubble");
  const retryIdx = PAGE.indexOf("const retryLast");
  assert.ok(retryIdx > 0, "a retry handler must exist");
  const retryBody = PAGE.slice(retryIdx, retryIdx + 900);
  assert.match(
    retryBody,
    /last\.failed \|\| last\.stopped/,
    "only failed or stopped answers are dropped before retrying",
  );
  assert.match(retryBody, /role === "user"/, "retry targets the last user message");
  assert.ok(!retryBody.includes('role: "user", content: message }'), "retry must not append a second user bubble");
});

test("a retry button is offered on failed and stopped answers only", () => {
  assert.match(
    PAGE,
    /turn\.role === "assistant" && \(turn\.failed \|\| turn\.stopped\)/,
    "Retry appears exactly where an answer is incomplete",
  );
  assert.ok(
    !/turn\.role === "assistant" && !turn\.failed && \(/.test(PAGE),
    "the Listen/Copy row must not show for incomplete answers",
  );
});

test("tool feedback stays visible: unavailable tools are named, not swallowed", () => {
  assert.match(PAGE, /unavailable/, "unavailable tools are reported in the meta line");
  assert.match(PAGE, /describeTools/, "tool results are described on the turn");
});

test("a completed answer still offers Listen and reports who answered", () => {
  assert.match(PAGE, /answered by /, "the model identity stays on the reply");
  assert.match(PAGE, /speakTurn/, "Listen remains wired for completed answers");
});
