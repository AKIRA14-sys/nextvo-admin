import assert from "node:assert/strict";
import test from "node:test";
import {
  buildModelPanel,
  MODEL_SETTINGS_KEY,
  parseModelChoice,
  preferModel,
  sameChoice,
} from "../src/lib/ai-model-panel";
import { MODELS } from "../src/lib/server/ai/registry";
import type { ModelSpec } from "../src/lib/server/ai/types";
import { loadZenitsuSettings } from "../src/lib/zenitsu-settings";

/**
 * The model & provider control panel (G4).
 *
 * What matters here: the panel can never leak a key, a paid model cannot become
 * selectable by accident, Groq stays disabled until someone verifies it, an
 * unconfigured provider is reported honestly, and the owner's preference reorders the
 * gateway chain without ever widening it.
 */

const ALLOWED_ROW_KEYS = new Set([
  "provider",
  "id",
  "label",
  "cost",
  "enabled",
  "disabledReason",
  "tasks",
  "providerConfigured",
  "selectable",
  "unavailableReason",
  "preferred",
  "lastKnownGood",
]);

function spec(overrides: Partial<ModelSpec> & Pick<ModelSpec, "provider" | "id">): ModelSpec {
  return {
    label: overrides.id,
    cost: "free",
    enabled: true,
    contextTokens: 32_000,
    tasks: ["classification"],
    jsonMode: false,
    streaming: true,
    ...overrides,
  };
}

test("parseModelChoice accepts a shaped choice and refuses everything else", () => {
  assert.deepEqual(parseModelChoice({ provider: "nvidia", id: "nvidia/nemotron-3.5-lightning-30b-a3b" }), {
    provider: "nvidia",
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
  });
  assert.equal(parseModelChoice({ provider: "skynet", id: "x" }), null, "unknown provider");
  assert.equal(parseModelChoice({ provider: "nvidia" }), null, "missing id");
  assert.equal(parseModelChoice({ provider: "nvidia", id: "" }), null, "empty id");
  assert.equal(parseModelChoice({ provider: "nvidia", id: "x".repeat(201) }), null, "absurd id length");
  assert.equal(parseModelChoice(["nvidia", "x"]), null, "arrays are not choices");
  assert.equal(parseModelChoice(null), null);
  assert.equal(parseModelChoice("nvidia/x"), null);
});

test("the panel reports the whole registry without leaking anything key-shaped", () => {
  const panel = buildModelPanel({
    available: ["nvidia", "gemini"],
    allowPaid: false,
    preferred: null,
    lastKnownGood: null,
    models: MODELS,
  });
  assert.equal(panel.rows.length, MODELS.length);
  assert.equal(panel.allowPaid, false);
  for (const row of panel.rows) {
    for (const key of Object.keys(row)) {
      assert.ok(ALLOWED_ROW_KEYS.has(key), `unexpected row field "${key}" — the panel must stay key-free`);
      assert.ok(!/secret|token|apikey|api_key/i.test(key), `field "${key}" looks credential-shaped`);
    }
  }
});

test("an unconfigured provider is reported honestly, not silently selectable", () => {
  const panel = buildModelPanel({
    available: [],
    allowPaid: false,
    preferred: null,
    lastKnownGood: null,
    models: MODELS,
  });
  for (const row of panel.rows) {
    if (row.enabled) {
      assert.equal(row.providerConfigured, false);
      assert.equal(row.selectable, false);
      assert.match(row.unavailableReason ?? "", /No API key is configured/);
    }
  }
});

test("a paid model is locked until the opt-in is exactly on", () => {
  const paid = [spec({ provider: "groq", id: "paid-model", cost: "paid" })];
  const locked = buildModelPanel({
    available: ["groq"],
    allowPaid: false,
    preferred: null,
    lastKnownGood: null,
    models: paid,
  });
  assert.equal(locked.rows[0].selectable, false);
  assert.match(locked.rows[0].unavailableReason ?? "", /NEXTVO_AI_ALLOW_PAID/);

  const unlocked = buildModelPanel({
    available: ["groq"],
    allowPaid: true,
    preferred: null,
    lastKnownGood: null,
    models: paid,
  });
  assert.equal(unlocked.rows[0].selectable, true);
  assert.equal(unlocked.rows[0].unavailableReason, null);
});

test("Groq stays disabled in the shipped registry until it is verified", () => {
  const groq = MODELS.filter((model) => model.provider === "groq");
  assert.ok(groq.length > 0, "the Groq adapter entry exists");
  for (const model of groq) {
    assert.equal(model.enabled, false, `${model.id} must stay disabled until billing terms are verified`);
    assert.ok(model.disabledReason, "a disabled model must say why");
  }
});

test("preferred and last-known-good flags land on the right rows", () => {
  const choice = { provider: "nvidia" as const, id: MODELS[0].id };
  const panel = buildModelPanel({
    available: ["nvidia"],
    allowPaid: false,
    preferred: choice,
    lastKnownGood: choice,
    models: MODELS,
  });
  const flagged = panel.rows.filter((row) => row.preferred && row.lastKnownGood);
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].id, MODELS[0].id);
  assert.equal(panel.preferred?.id, MODELS[0].id);
  assert.equal(panel.lastKnownGood?.id, MODELS[0].id);
});

test("preferModel moves the chosen model to the front and never invents one", () => {
  const [first, second, third] = MODELS;
  assert.notEqual(first.id, second.id);

  const reordered = preferModel(MODELS, { provider: third.provider, id: third.id });
  assert.equal(reordered[0].id, third.id, "preference leads the chain");
  assert.equal(reordered.length, MODELS.length, "the chain is never shortened");
  assert.deepEqual(
    reordered.slice(1).map((m) => m.id),
    [first.id, second.id].concat(MODELS.slice(3).map((m) => m.id)),
    "relative order of the rest is preserved",
  );

  const unknown = preferModel(MODELS, { provider: "nvidia", id: "not-in-registry" });
  assert.deepEqual(
    unknown.map((m) => m.id),
    MODELS.map((m) => m.id),
    "an unknown preference is a no-op, never a substitution",
  );

  const none = preferModel(MODELS, null);
  assert.deepEqual(
    none.map((m) => m.id),
    MODELS.map((m) => m.id),
  );
  assert.notEqual(none, MODELS, "the input array is not mutated");
});

test("sameChoice compares provider+id and treats nulls as never equal", () => {
  const a = { provider: "gemini" as const, id: "gemini-3.1-flash-lite" };
  assert.ok(sameChoice(a, { provider: "gemini", id: "gemini-3.1-flash-lite" }));
  assert.ok(!sameChoice(a, { provider: "nvidia", id: "gemini-3.1-flash-lite" }));
  assert.ok(!sameChoice(a, null));
  assert.ok(!sameChoice(null, null));
});

test("the model row key is stable — moving it would orphan every saved preference", () => {
  assert.equal(MODEL_SETTINGS_KEY, "zenitsu/model");
});

test("loadZenitsuSettings merges the model row so an instructions save cannot wipe the preference", async () => {
  let call = 0;
  const fake = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            call += 1;
            if (call === 1) {
              // The zenitsu row a plain settings save writes: no modelChoice inside.
              return { data: { key: "zenitsu", value: { addressAs: "sir", temperature: 0.4 } }, error: null };
            }
            return {
              data: { key: "zenitsu/model", value: { preferred: { provider: "gemini", id: "gemini-3.1-flash-lite" } } },
              error: null,
            };
          },
        }),
      }),
    }),
  };
  const settings = await loadZenitsuSettings(fake as never);
  assert.equal(settings.addressAs, "sir");
  assert.equal(settings.temperature, 0.4);
  assert.deepEqual(settings.modelChoice, { provider: "gemini", id: "gemini-3.1-flash-lite" });
});
