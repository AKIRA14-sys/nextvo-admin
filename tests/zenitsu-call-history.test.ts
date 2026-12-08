import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * STEP 8 — history UI and route behaviour.
 *
 * The SQL suite proves isolation in the database. This file checks the parts the database
 * cannot see: that the routes do not re-implement scoping badly, that an export is an
 * attachment, and that the history page does not quietly stop explaining what a call was.
 */

const read = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");
const squashed = (relative: string) => read(relative).replace(/\s+/g, " ");

const HISTORY_ROUTE = "src/app/api/zenitsu/call/history/route.ts";
const EXPORT_ROUTE = "src/app/api/zenitsu/call/history/export/route.ts";
const HISTORY_PAGE = "src/app/(admin)/zenitsu/call/history/page.tsx";
const CALL_PAGE = "src/app/(admin)/zenitsu/call/page.tsx";

// -------------------------------------------------------------------------------------
// Routes
// -------------------------------------------------------------------------------------

test("the history route requires an admin and does not scope by hand", () => {
  const source = read(HISTORY_ROUTE);
  assert.match(source, /requireAdmin\(\)/, "one guard, not a second hand-rolled copy");
  assert.match(source, /nextvo_call_history/, "scoping lives in the function");
  assert.ok(!/eq\("admin_id"/.test(source), "filtering in the route would be a second, drift-prone source of truth");
});

test("the history route bounds what a caller may ask for", () => {
  const source = read(HISTORY_ROUTE);
  assert.match(source, /max\(100\)/, "an unbounded limit is a way to read everything at once");
  assert.match(source, /max\(200\)/, "search terms are bounded too");
});

test("a failed sweep does not fail the read", () => {
  // History is worth showing even when the cleanup could not run.
  const source = squashed(HISTORY_ROUTE);
  assert.match(source, /sweep\.error[\s\S]{0,120}console\.error/);
  assert.ok(!/if \(sweep\.error\) return/.test(source), "a sweep failure must not hide the calls");
});

test("the export is served as a file, not a page", () => {
  const source = read(EXPORT_ROUTE);
  assert.match(source, /content-disposition/);
  assert.match(source, /attachment;/, "an export that opens in a tab is not an export");
  assert.match(source, /no-store/, "verbatim transcripts must not sit in a shared cache");
});

test("the export route rejects a malformed id without touching the database", () => {
  const source = read(EXPORT_ROUTE);
  assert.match(source, /0-9a-f/, "the id is pattern-checked before the RPC");
});

test("missing and foreign ids return one answer", () => {
  const source = squashed(EXPORT_ROUTE);
  // A distinct 403 for someone else's call would confirm that it exists.
  const messages = source.match(/That call does not exist\./g) ?? [];
  assert.equal(messages.length, 2, "both the malformed case and the refused case say the same thing");
});

// -------------------------------------------------------------------------------------
// History page
// -------------------------------------------------------------------------------------

test("the history page says what it is protecting, without overselling", () => {
  const source = squashed(HISTORY_PAGE);
  assert.match(source, /Scoped to your account alone/);
  assert.match(source, /filters on auth\.uid\(\).*inside Postgres/, "the comment must state where isolation happens");
});

test("the page offers export and search — the two things history is for", () => {
  const source = read(HISTORY_PAGE);
  assert.match(source, /Search call transcripts/);
  assert.match(source, /\/api\/zenitsu\/call\/history\/export\?id=/);
});

test("an empty call is described rather than shown as a blank card", () => {
  // A call that ended before anything was said is a real, explainable outcome.
  assert.match(read(HISTORY_PAGE), /ended before anything was said/);
});

test("a failed load is visible, not an empty list", () => {
  // An empty state and an error state look identical if the error is swallowed.
  const source = read(HISTORY_PAGE);
  assert.match(source, /setError\(/);
  assert.match(source, /Could not be reached|could not be loaded/);
});

test("notes are bounded in the UI as well as the database", () => {
  // The check constraint is the real limit; this stops a save that is certain to fail.
  assert.match(read(HISTORY_PAGE), /length > 1000/);
});

test("times are shown in Lagos, not the viewer's machine", () => {
  assert.match(read(HISTORY_PAGE), /timeZone: "Africa\/Lagos"/);
});

test("the call screen links to history", () => {
  const source = read(CALL_PAGE);
  assert.match(source, /href="\/zenitsu\/call\/history"/);
  assert.match(source, /Past calls/);
});
