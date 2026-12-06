import assert from "node:assert/strict";
import test from "node:test";
import {
  BRIEF_SYSTEM_PROMPT,
  buildPasteBlock,
  draftResultMessage,
  PASTE_SYSTEM_PROMPT,
  SUPPLIER_SYSTEM_PROMPT,
  systemPromptFor,
} from "../src/lib/ai-product-draft";
import { readAiDraft } from "../src/lib/server/nvidia";

/**
 * Paste mode exists to answer one request: "read this description and write what's in
 * the box and how to use it". Unlike supplier mode it is allowed to state obvious
 * contents, because a listing that omits them is the normal case and a blank box helps
 * nobody. Every assumption must be named so the owner can correct it.
 */

const POSTER = [{ key: "width", label: "Width", type: "text" as const }];

test("paste mode is allowed to state obviously implied contents", () => {
  assert.match(PASTE_SYSTEM_PROMPT, /whats_in_the_box/);
  assert.match(PASTE_SYSTEM_PROMPT, /charging cable when it/);
  assert.match(PASTE_SYSTEM_PROMPT, /Three to six items is normal/);
  // And it must still forbid inventing accessories or gifts.
  assert.match(PASTE_SYSTEM_PROMPT, /Do not invent extra accessories, free gifts/);
});

test("paste mode must disclose what it assumed", () => {
  assert.match(PASTE_SYSTEM_PROMPT, /assumed/);
  assert.match(PASTE_SYSTEM_PROMPT, /assume rather than read|had to assume/);
});

test("each mode has its own prompt, and paste is the only one that permits padding", () => {
  // Mirrored prompts would let a wrong mode apply silently, so all three must differ.
  const prompts = [systemPromptFor("supplier"), systemPromptFor("brief"), systemPromptFor("paste")];
  assert.equal(new Set(prompts).size, 3);
  // Only paste mode may add an item that was not written down.
  assert.match(PASTE_SYSTEM_PROMPT, /charging cable when it/);
  assert.ok(!/charging cable when it/.test(SUPPLIER_SYSTEM_PROMPT));
  assert.ok(!/charging cable when it/.test(BRIEF_SYSTEM_PROMPT));
  // Both stricter modes still forbid the behaviour paste mode allows.
  assert.match(SUPPLIER_SYSTEM_PROMPT, /Never infer/);
  assert.match(BRIEF_SYSTEM_PROMPT, /do not introduce a fact/);
});

test("the pasted description is sent whole, with the title only as context", () => {
  const block = buildPasteBlock("Rechargeable power bank with 10000mAh and two USB ports.", "PowerCore 10K", "Anker");
  assert.ok(block.startsWith("Product description supplied by the store owner:"));
  assert.ok(block.includes("10000mAh and two USB ports"));
  assert.ok(block.includes("Brand: Anker"));
  assert.ok(block.includes("Product name: PowerCore 10K"));
});

test("an over-long paste is truncated and marked rather than silently cut", () => {
  const block = buildPasteBlock("y".repeat(500), "T", null, 120);
  assert.ok(block.includes("[description truncated]"));
  assert.ok(block.length < 400);
});

test("a paste reply carrying assumptions parses and keeps them", () => {
  const reply = JSON.stringify({
    description: "A 10000mAh power bank with two USB ports and 22.5W fast charging.",
    whats_in_the_box: ["10,000mAh power bank", "USB-C charging cable", "User manual"],
    how_to_use: [
      "Charge the power bank fully before first use.",
      "Press the power button to check the battery level.",
      "Plug your phone into either USB port to charge.",
    ],
    specifications: [],
    not_found: ["capacity"],
    assumed: ["A USB-C charging cable is included", "It has a power button to show battery level"],
  });
  const read = readAiDraft(reply, ["capacity"]);
  assert.ok(read.ok);
  assert.equal(read.draft.whats_in_the_box.length, 3);
  assert.equal(read.draft.how_to_use.length, 3);
  assert.equal(read.draft.assumed.length, 2);
  assert.match(read.draft.assumed[0], /USB-C charging cable/);
});

test("a reply from an older prompt without an assumed field still validates", () => {
  // Only paste mode is asked for `assumed`; the other modes omit it.
  const reply = JSON.stringify({
    description: "A poster.",
    whats_in_the_box: [],
    how_to_use: [],
    specifications: [],
    not_found: ["width"],
  });
  const read = readAiDraft(
    reply,
    POSTER.map((f) => f.key),
  );
  assert.ok(read.ok);
  assert.deepEqual(read.draft.assumed, []);
});

test("paste mode does not report missing fields as a failure", () => {
  // The owner asked for guides; blank specification fields are expected, not an error.
  const summary = {
    found: [],
    missing: ["width"],
    descriptionChanged: true,
    howToUse: ["Step one", "Step two"],
    boxItems: ["The item"],
  };
  const message = draftResultMessage(summary, 1, "paste");
  assert.match(message, /2 how-to steps/);
  assert.match(message, /1 box item/);
  assert.match(message, /Check the guides below/);
  assert.match(message, /could not be filled from this text/);
});
