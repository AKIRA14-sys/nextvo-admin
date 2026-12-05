import assert from "node:assert/strict";
import test from "node:test";
import { formatGuideList, mergeGuides, parseGuideList, readGuides, validateGuides } from "../src/lib/product-guides";

test("one line becomes one list item, and pasted bullets or numbers are stripped", () => {
  assert.deepEqual(parseGuideList("1x Power Bank\n1x Cable\n1x Manual"), ["1x Power Bank", "1x Cable", "1x Manual"]);
  // Owners paste numbered or bulleted lists out of a supplier page.
  assert.deepEqual(parseGuideList("1. Charge fully\n2) Plug in\n- Done\n• Extra"), [
    "Charge fully",
    "Plug in",
    "Done",
    "Extra",
  ]);
  // Blank lines must never become empty bullets on the product page.
  assert.deepEqual(parseGuideList("a\n\n\n b \n"), ["a", "b"]);
  assert.deepEqual(parseGuideList(""), []);
  assert.deepEqual(parseGuideList(null), []);
});

test("lists round-trip through the textarea", () => {
  const items = ["1x Power Bank", "1x Type-C Cable"];
  assert.equal(formatGuideList(items), "1x Power Bank\n1x Type-C Cable");
  assert.deepEqual(parseGuideList(formatGuideList(items)), items);
  assert.equal(formatGuideList("not an array"), "");
  assert.equal(formatGuideList([1, "ok", null]), "ok");
});

test("existing guides are read back, including older string-shaped values", () => {
  const fromArray = readGuides({ whats_in_the_box: ["A", "B"], how_to_use: ["Step 1"] });
  assert.deepEqual(fromArray, { whats_in_the_box: ["A", "B"], how_to_use: ["Step 1"] });
  // An older product may have stored a single newline-joined string.
  const fromString = readGuides({ whats_in_the_box: "A\nB", how_to_use: "Step 1" });
  assert.deepEqual(fromString, { whats_in_the_box: ["A", "B"], how_to_use: ["Step 1"] });
  assert.deepEqual(readGuides(null), { whats_in_the_box: [], how_to_use: [] });
  assert.deepEqual(readGuides([]), { whats_in_the_box: [], how_to_use: [] });
});

test("merging guides never touches unrelated attributes", () => {
  // This is the regression that made a price-only edit delete storefront-curated keys.
  const existing = {
    short_description: "Fast charging",
    specifications: [{ label: "Capacity", value: "20000mAh" }],
    colour: "black",
  };
  const merged = mergeGuides(existing, {
    whats_in_the_box: ["1x Power Bank", "1x Cable"],
    how_to_use: ["Charge fully"],
  });
  assert.deepEqual(merged.short_description, "Fast charging");
  assert.deepEqual(merged.specifications, [{ label: "Capacity", value: "20000mAh" }]);
  assert.equal(merged.colour, "black");
  assert.deepEqual(merged.whats_in_the_box, ["1x Power Bank", "1x Cable"]);
  assert.deepEqual(merged.how_to_use, ["Charge fully"]);
  // The input object is not mutated; the save path reuses it.
  assert.equal("whats_in_the_box" in existing, false);
});

test("clearing a guide removes the key instead of storing an empty array", () => {
  const merged = mergeGuides({ whats_in_the_box: ["Old"], how_to_use: ["Old step"] }, { whats_in_the_box: [] });
  assert.equal("whats_in_the_box" in merged, false);
  // An untouched guide is left exactly as it was.
  assert.deepEqual(merged.how_to_use, ["Old step"]);
  // Undefined means "this editor did not manage that key".
  assert.deepEqual(mergeGuides({ whats_in_the_box: ["Keep"], how_to_use: ["Keep"] }, { whats_in_the_box: undefined }), {
    whats_in_the_box: ["Keep"],
    how_to_use: ["Keep"],
  });
});

test("whitespace-only lines are dropped on merge", () => {
  const merged = mergeGuides({}, { how_to_use: ["  ", "Real step", ""] });
  assert.deepEqual(merged.how_to_use, ["Real step"]);
  assert.equal("how_to_use" in mergeGuides({}, { how_to_use: ["  "] }), false);
});

test("guides are bounded so a pasted document cannot bloat the row", () => {
  assert.equal(parseGuideList(Array.from({ length: 40 }, (_, i) => `item ${i}`).join("\n")).length, 20);
  assert.equal(parseGuideList("x".repeat(500)).length, 1);
  assert.equal(parseGuideList("x".repeat(500))[0].length, 160);
  assert.equal(validateGuides({ whats_in_the_box: ["ok"], how_to_use: ["ok"] }), null);
  assert.match(validateGuides({ whats_in_the_box: Array(21).fill("x"), how_to_use: [] }) ?? "", /at most 20/);
  assert.match(validateGuides({ whats_in_the_box: [], how_to_use: ["y".repeat(200)] }) ?? "", /160 characters/);
});
