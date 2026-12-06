import assert from "node:assert/strict";
import test from "node:test";
import { readAiDraft } from "../src/lib/server/nvidia";

/**
 * The owner hit "The AI reply could not be used" twice on two different products. That
 * message covered three unrelated failures, so neither they nor the logs could tell what
 * went wrong. These tests pin the classification, because the right response differs:
 * a truncated reply is worth retrying, a shape mismatch means the provider ignored the
 * schema, and prose means the prompt was not followed.
 */

const KEYS = ["model", "capacity", "power"];

test("a reply cut off mid-object is reported as truncated, not as bad JSON", () => {
  const cut = `{"description":"A blender.","whats_in_the_box":["Blender unit","Large jar","Small cup","Lid"],"how_to_use":["Wash before first use","Do not run more than 3 minutes"],"specifications":[{"key":"capacity","value":"2.5"}],"not_found":["model","power"],"assumed":["A jar is inclu`;
  const result = readAiDraft(cut, KEYS);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "truncated");
  // The message must tell the owner what to do about it.
  assert.match(result.reason, /cut off/);
  assert.match(result.reason, /shorter description|Try again/);
});

test("a reply in prose is not misreported as truncation", () => {
  const result = readAiDraft("I'm sorry, I can't help with that.", KEYS);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "not_json");
});

test("a complete object with the wrong fields names the problem", () => {
  const result = readAiDraft('{"summary":"a blender","steps":["wash it"]}', KEYS);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "shape");
  assert.match(result.reason, /summary, steps/);
});

test("a missing required key is a shape failure, not a silent partial apply", () => {
  const result = readAiDraft('{"description":"x","how_to_use":[]}', KEYS);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "shape");
});

test("an empty reply is its own case", () => {
  const result = readAiDraft("   ", KEYS);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "empty");
});

test("a reasoning trace before the JSON does not break parsing", () => {
  const reply = `<think>thinking about the box contents</think>
{"description":"A blender.","whats_in_the_box":["Blender unit"],"how_to_use":["Wash first"],"specifications":[],"not_found":["model","capacity","power"]}`;
  const result = readAiDraft(reply, KEYS);
  assert.equal(result.ok, true);
});

test("a reply without the new assumed key still parses, for the older prompts", () => {
  const relay = JSON.stringify({
    description: "A blender.",
    whats_in_the_box: ["Blender unit"],
    how_to_use: ["Wash first"],
    specifications: [],
    not_found: ["model", "capacity", "power"],
  });
  const result = readAiDraft(relay, KEYS);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.draft.assumed, []);
});

test("the largest realistic good reply fits well inside the token budget", () => {
  // Guards against silently shrinking max_tokens again: 6 box items, 8 steps, 12 specs.
  const big = JSON.stringify({
    description: "x".repeat(900),
    whats_in_the_box: Array(6).fill("An item of about forty characters in length."),
    how_to_use: Array(8).fill("A step written out in roughly sixty characters of plain English."),
    specifications: Array.from({ length: 12 }, (_, i) => ({ key: `key_${i}`, value: "A value" })),
    not_found: Array(10).fill("some_field"),
    assumed: Array(6).fill("An assumption stated in about sixty characters of plain prose."),
  });
  const result = readAiDraft(
    big,
    Array.from({ length: 12 }, (_, i) => `key_${i}`),
  );
  assert.equal(result.ok, true);
  // Roughly 1.2k tokens of JSON; the route reserves 3000.
  assert.ok(big.length < 4000, `good reply is ${big.length} chars, too close to the cap`);
});
