import assert from "node:assert/strict";
import test from "node:test";
import {
  AI_DEFAULT_BASE_URL,
  AI_DEFAULT_MODEL,
  aiDraftSchema,
  chatCompletion,
  extractJsonObject,
  readAiDraft,
} from "../src/lib/server/nvidia";
import {
  AI_SYSTEM_PROMPT,
  buildSourceBlock,
  describeFields,
  draftResultMessage,
  summariseDraft,
} from "../src/lib/ai-product-draft";
import type { SpecificationField } from "../src/lib/product-specifications";

/** The blender template, which is what the live Jumia import hit. */
const BLENDER_FIELDS: SpecificationField[] = [
  { key: "model", label: "Model", type: "text" },
  { key: "capacity", label: "Capacity", type: "measurement", units: ["L", "ml"] },
  { key: "power", label: "Power", type: "measurement", units: ["W"] },
  { key: "speed_settings", label: "Speed settings", type: "number" },
  { key: "blade_material", label: "Blade material", type: "text" },
  { key: "functions", label: "Functions", type: "multi_select", allowCustom: true },
];
const BLENDER_KEYS = BLENDER_FIELDS.map((field) => field.key);

function reply(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    description: "A 2.5 litre blender for smoothies and ice crushing.",
    whats_in_the_box: [],
    how_to_use: ["Do not run at maximum power for more than 3 minutes."],
    specifications: [],
    not_found: BLENDER_KEYS,
    ...overrides,
  });
}

test("the system prompt forbids inventing facts and demands the five keys", () => {
  for (const rule of ["Never state a measurement", "Never guess a number", "whats_in_the_box", "not_found"]) {
    assert.ok(AI_SYSTEM_PROMPT.includes(rule), `prompt must state: ${rule}`);
  }
});

test("every advertised field key is sent to the model, with units and options", () => {
  const described = describeFields(BLENDER_FIELDS);
  assert.ok(described.includes('key "capacity"'));
  assert.ok(described.includes("units L or ml"));
  assert.ok(describeFields([]).includes("no specification fields"));
});

test("the source block carries the spec table and feature list through", () => {
  const block = buildSourceBlock({
    title: "KETECH 2.5L Blender",
    brand: "KETECH",
    description: "Warning text.",
    features: ["Two jars"],
    specifications: { SKU: "KE944HA76UWXYNAFAMZ", "Weight (kg)": "1" },
  });
  assert.ok(block.includes("Title: KETECH 2.5L Blender"));
  assert.ok(block.includes("Brand: KETECH"));
  assert.ok(block.includes("- Two jars"));
  assert.ok(block.includes("- Weight (kg): 1"));
});

test("an over-long source is truncated and says so, rather than silently cut", () => {
  const block = buildSourceBlock({ title: "Long", description: "x".repeat(200) }, 120);
  assert.ok(block.endsWith("[listing truncated]"));
  assert.ok(block.length < 200);
});

test("blank supplier values are omitted instead of rendering empty labels", () => {
  const block = buildSourceBlock({
    title: "T",
    brand: null,
    description: "   ",
    features: ["", "  "],
    specifications: {},
  });
  assert.equal(block, "Title: T");
});

test("JSON is recovered from a markdown fence and from surrounding prose", () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonObject('Here you go:\n{"a":1}\nHope that helps'), { a: 1 });
  // No object at all must fail rather than yield a partial guess.
  assert.equal(extractJsonObject("I cannot help with that."), null);
  assert.equal(extractJsonObject("[1,2,3]"), null);
  assert.equal(extractJsonObject('{"broken": '), null);
});

test("a spec key outside the category template is dropped, never applied", () => {
  const result = readAiDraft(
    reply({
      specifications: [
        { key: "capacity", value: "2.5 L" },
        { key: "warranty_months", value: "6" },
        { key: "power", value: "   " },
      ],
      not_found: ["model", "power", "speed_settings", "blade_material"],
    }),
    BLENDER_KEYS,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.draft.specifications, [{ key: "capacity", value: "2.5 L" }]);
  assert.deepEqual(result.dropped, ["warranty_months", "power"]);
});

test("a reply missing a required key is rejected instead of half-applied", () => {
  const partial = JSON.stringify({ description: "ok", how_to_use: [] });
  const result = readAiDraft(partial, BLENDER_KEYS);
  assert.equal(result.ok, false);
});

test("the live Jumia listing produces a draft that admits what it could not find", () => {
  // What a correct model should return for the real KETECH payload: usage text exists,
  // no wattage, no blade material, no speed settings, no model number.
  const result = readAiDraft(
    reply({
      description: "A 2.5 litre KETECH blender with two jars for smoothies and ice crushing.",
      how_to_use: [
        "Do not run the blender at maximum power for more than 3 consecutive minutes.",
        "For beans or hard ingredients, use the small cup and switch to maximum power quickly.",
        "A slight smell on first use is normal and goes away after a few uses.",
      ],
      specifications: [{ key: "capacity", value: "2.5" }],
      not_found: ["model", "power", "speed_settings", "blade_material", "functions"],
    }),
    BLENDER_KEYS,
  );
  assert.ok(result.ok);
  const summary = summariseDraft(result.draft, BLENDER_FIELDS, "");
  assert.equal(summary.found.length, 1);
  assert.equal(summary.howToUse.length, 3);
  // Nothing is invented for the four fields the listing never states.
  assert.deepEqual(summary.missing.sort(), ["blade_material", "functions", "model", "power", "speed_settings"]);

  const message = draftResultMessage(summary, BLENDER_FIELDS.length);
  assert.match(message, /Found 1 of 6 specifications/);
  assert.match(message, /3 how-to steps/);
  assert.match(message, /need manual entry/);
});

test("a field the model forgot to list is still counted as missing", () => {
  const result = readAiDraft(reply({ not_found: ["model"] }), BLENDER_KEYS);
  assert.ok(result.ok);
  const summary = summariseDraft(result.draft, BLENDER_FIELDS, "");
  // The model listed only "model" in not_found, but it filled nothing, so all six
  // fields must still reach the owner as needing manual entry.
  assert.deepEqual(summary.missing.sort(), BLENDER_KEYS.slice().sort());
});

test("brand is never reported as a missing specification field", () => {
  const fields = [...BLENDER_FIELDS, { key: "brand", label: "Brand", type: "text" as const }];
  const result = readAiDraft(
    reply({ not_found: [] }),
    fields.map((field) => field.key),
  );
  assert.ok(result.ok);
  assert.ok(!summariseDraft(result.draft, fields, "").missing.includes("brand"));
});

test("an unchanged description is not reported as rewritten", () => {
  const original = "A 2.5 litre blender for smoothies and ice crushing.";
  const result = readAiDraft(reply(), BLENDER_KEYS);
  assert.ok(result.ok);
  assert.equal(summariseDraft(result.draft, BLENDER_FIELDS, original).descriptionChanged, false);
  assert.equal(summariseDraft(result.draft, BLENDER_FIELDS, "old text").descriptionChanged, true);
});

test("an empty draft tells the owner nothing changed", () => {
  const result = readAiDraft(
    reply({ description: "", how_to_use: [], whats_in_the_box: [], specifications: [], not_found: BLENDER_KEYS }),
    BLENDER_KEYS,
  );
  assert.ok(result.ok);
  const summary = summariseDraft(result.draft, BLENDER_FIELDS, "");
  assert.match(draftResultMessage(summary, BLENDER_FIELDS.length), /could not find anything usable/);
});

test("the schema rejects oversized box lists and over-long strings", () => {
  assert.equal(
    aiDraftSchema.safeParse({ ...JSON.parse(reply()), whats_in_the_box: Array(21).fill("x") }).success,
    false,
  );
  assert.equal(aiDraftSchema.safeParse({ ...JSON.parse(reply()), description: "x".repeat(4001) }).success, false);
});

function fakeFetch(payload: unknown, init: { status?: number } = {}) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const impl = (async (url: string | URL | Request, options?: RequestInit) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(options?.body ?? "{}")),
      headers: (options?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify(payload), {
      status: init.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("the request disables reasoning, pins temperature to zero and asks for JSON", async () => {
  const { impl, calls } = fakeFetch({ choices: [{ message: { content: reply() } }] });
  const result = await chatCompletion({
    apiKey: "nvapi-test",
    model: AI_DEFAULT_MODEL,
    baseUrl: AI_DEFAULT_BASE_URL,
    system: "sys",
    user: "usr",
    fetchImpl: impl,
  });
  assert.ok(result.ok);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://integrate.api.nvidia.com/v1/chat/completions");
  assert.equal(calls[0].headers.Authorization, "Bearer nvapi-test");
  assert.equal(calls[0].body.model, "nvidia/nemotron-3.5-lightning-30b-a3b");
  assert.equal(calls[0].body.temperature, 0);
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
  // Without this a reasoning model spends the token budget thinking and truncates the JSON.
  assert.deepEqual(calls[0].body.chat_template_kwargs, { enable_thinking: false });
});

test("a reply delivered in a reasoning field is recovered instead of reported empty", async () => {
  const { impl } = fakeFetch({
    choices: [{ message: { content: "", reasoning_content: reply() }, finish_reason: "stop" }],
  });
  const result = await chatCompletion({
    apiKey: "k",
    model: AI_DEFAULT_MODEL,
    baseUrl: AI_DEFAULT_BASE_URL,
    system: "",
    user: "",
    fetchImpl: impl,
  });
  assert.ok(result.ok);
  if (result.ok) assert.match(result.text, /whats_in_the_box/);
});

test("provider failures map to honest statuses and never leak the provider body", async () => {
  const rateLimited = await chatCompletion({
    apiKey: "k",
    model: AI_DEFAULT_MODEL,
    baseUrl: AI_DEFAULT_BASE_URL,
    system: "",
    user: "",
    fetchImpl: fakeFetch({ error: "secret detail" }, { status: 429 }).impl,
  });
  assert.equal(rateLimited.ok, false);
  if (!rateLimited.ok) {
    assert.equal(rateLimited.status, 429);
    assert.ok(!rateLimited.message.includes("secret detail"));
  }

  const broken = await chatCompletion({
    apiKey: "k",
    model: AI_DEFAULT_MODEL,
    baseUrl: AI_DEFAULT_BASE_URL,
    system: "",
    user: "",
    fetchImpl: fakeFetch({ choices: [{ message: { content: "" } }] }).impl,
  });
  assert.equal(broken.ok, false);

  const offline = await chatCompletion({
    apiKey: "k",
    model: AI_DEFAULT_MODEL,
    baseUrl: AI_DEFAULT_BASE_URL,
    system: "",
    user: "",
    fetchImpl: (async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch,
  });
  assert.equal(offline.ok, false);
  if (!offline.ok) assert.equal(offline.status, 502);
});
