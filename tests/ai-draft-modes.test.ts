import assert from "node:assert/strict";
import test from "node:test";
import {
  assessSource,
  BRIEF_SYSTEM_PROMPT,
  buildBriefBlock,
  draftResultMessage,
  matchFieldKey,
  measureSource,
  SUPPLIER_SYSTEM_PROMPT,
  systemPromptFor,
  THIN_COVERAGE,
} from "../src/lib/ai-product-draft";
import type { SpecificationField } from "../src/lib/product-specifications";

const POWER_BANK: SpecificationField[] = [
  { key: "model", label: "Model", type: "text" },
  { key: "capacity", label: "Capacity", type: "measurement", units: ["mAh"] },
  { key: "output_ports", label: "Output ports", type: "number" },
  { key: "max_output", label: "Max output", type: "measurement", units: ["W"] },
  { key: "fast_charging", label: "Fast charging", type: "boolean" },
];

/** The real Jumia blender: warnings only, a SKU and a weight. */
const THIN_LISTING = {
  title: "KETECH 2.5L Industrial Food Processor Blender",
  description:
    "Do not run the blender at maximum power for more than 3 consecutive minutes. You may notice a slight smell when you first use the blender. This is normal!",
  features: [] as string[],
  specifications: { SKU: "KE944HA76UWXYNAFAMZ", "Weight (kg)": "1" },
};

const BLENDER_FIELDS: SpecificationField[] = [
  { key: "model", label: "Model", type: "text" },
  { key: "capacity", label: "Capacity", type: "measurement" },
  { key: "power", label: "Power", type: "measurement" },
  { key: "speed_settings", label: "Speed settings", type: "number" },
  { key: "blade_material", label: "Blade material", type: "text" },
  { key: "functions", label: "Functions", type: "multi_select" },
];

test("a thin supplier listing is flagged before the owner wastes a request", () => {
  const verdict = assessSource(THIN_LISTING, BLENDER_FIELDS);
  assert.equal(verdict.thin, true);
  assert.match(verdict.reason, /no values for the 6 fields|only 1 of the 6 fields/);
  assert.match(verdict.advice, /facts box|notes/i);
});

test("a rich supplier listing is not flagged", () => {
  const verdict = assessSource(
    {
      title: "Anker PowerCore 10000",
      description:
        "The Anker PowerCore 10000 delivers 10000mAh of power in a compact body. It has two USB-A output ports " +
        "with a combined 22.5W fast charge, charges a phone up to three times, and includes a travel pouch.",
      features: ["10000mAh capacity", "Two USB-A ports", "22.5W fast charge"],
      specifications: { Capacity: "10000mAh", "Max Output": "22.5W", "Output Ports": "2" },
    },
    POWER_BANK,
  );
  assert.equal(verdict.thin, false);
  assert.equal(verdict.reason, "");
});

test("placeholder spec values are ignored when reading the listing", () => {
  const TV = [
    { key: "screen_size", label: "Screen size", type: "measurement" as const },
    { key: "power", label: "Power", type: "text" as const },
  ];
  const signal = measureSource({ title: "TV", description: "", specifications: { Power: "See description" } }, TV);
  // "See description" must not count as supplying power.
  assert.deepEqual(signal.covered, []);
  assert.equal(signal.specRows, 0);
});

test("a product with no supplier listing at all is exactly the brief case", () => {
  // Anime sticker: nothing was ever imported, so there is nothing to measure and no
  // category template to measure against.
  const verdict = assessSource({ title: "Naruto vinyl sticker", description: "", features: [], specifications: {} });
  assert.equal(verdict.thin, true);
  assert.match(verdict.reason, /no supplier text/);
  assert.match(verdict.advice, /facts in the box/i);
});

test("brief mode sends the owner's notes and says they are confirmed", () => {
  const block = buildBriefBlock("10000mAh, 2 USB ports, 22.5W fast charge, black", "PowerCore 10K", "Anker");
  assert.ok(block.includes("Facts supplied by the store owner:"));
  assert.ok(block.includes("10000mAh, 2 USB ports"));
  assert.ok(block.includes("Brand: Anker"));
  assert.ok(block.includes("Product name: PowerCore 10K"));
  // Expansion is allowed in this mode, so the prompt must say so explicitly.
  assert.match(BRIEF_SYSTEM_PROMPT, /treat every item\s+in them as confirmed/i);
});

test("supplier mode still refuses to add selling copy", () => {
  assert.match(SUPPLIER_SYSTEM_PROMPT, /REORGANISE/);
  assert.match(SUPPLIER_SYSTEM_PROMPT, /belongs in "not_found"/);
});

test("each mode selects its own prompt, never the other", () => {
  assert.equal(systemPromptFor("brief"), BRIEF_SYSTEM_PROMPT);
  assert.equal(systemPromptFor("supplier"), SUPPLIER_SYSTEM_PROMPT);
  // But both carry the same no-invention rules.
  for (const prompt of [BRIEF_SYSTEM_PROMPT, SUPPLIER_SYSTEM_PROMPT]) {
    assert.match(prompt, /Never guess a number/);
    assert.match(prompt, /Use ONLY the facts/);
  }
});

test("an over-long brief is truncated and marked", () => {
  const block = buildBriefBlock("x".repeat(300), "T", null, 100);
  assert.ok(block.includes("[notes truncated]"));
  assert.ok(block.length < 300);
});

test("brief mode wording points at the notes, supplier mode at the box", () => {
  const summary = { found: [], missing: ["power"], descriptionChanged: true, howToUse: [], boxItems: [] };
  assert.match(draftResultMessage(summary, 5, "brief"), /not covered by your notes/);
  assert.match(draftResultMessage(summary, 5, "supplier"), /need manual entry/);
});

test("supplier labels map onto template keys so existing data is recognised", () => {
  assert.equal(matchFieldKey("Max Output", POWER_BANK), "max_output");
  assert.equal(matchFieldKey("capacity", POWER_BANK), "capacity");
  assert.equal(matchFieldKey("Output Ports", POWER_BANK), "output_ports");
  assert.equal(matchFieldKey("Warranty", POWER_BANK), null);
  assert.equal(matchFieldKey("   ", POWER_BANK), null);
});

test("the warning threshold is a share of the category's own fields", () => {
  assert.equal(THIN_COVERAGE, 0.4);
  // One of five fields is below the line.
  const thin = assessSource({ title: "Power bank", description: "10000mAh" }, POWER_BANK);
  assert.equal(thin.thin, true);
  // Two of four asked-for fields, plus a feature, clears the line.
  const fine = assessSource(
    {
      title: "Power bank",
      description: "10000mAh with two output ports",
      features: ["22.5W max output"],
      specifications: { Capacity: "10000mAh", "Output Ports": "2" },
    },
    POWER_BANK,
  );
  assert.equal(fine.thin, false);
});

test("the blender verdict is driven by field coverage, not by text volume", () => {
  // 741 characters of warnings used to look like "plenty of text".
  const verdict = assessSource({ ...THIN_LISTING, description: "x".repeat(741) }, BLENDER_FIELDS);
  assert.equal(verdict.thin, true);
  assert.match(verdict.reason, /no values for the 6 fields/);
  assert.ok(!/empty listing/.test(verdict.advice));
});
