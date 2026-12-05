import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STOREFRONT_SETTINGS,
  changedSettings,
  promoPercent,
  promoState,
  settingsFromRow,
  validateSettings,
  whatsappLink,
  type StorefrontSettings,
} from "../src/lib/storefront-settings";

const form = (overrides: Partial<StorefrontSettings> = {}): StorefrontSettings => ({
  ...DEFAULT_STOREFRONT_SETTINGS,
  ...overrides,
});

test("defaults match the storefront seed so an unloaded form still shows checkout values", () => {
  assert.equal(DEFAULT_STOREFRONT_SETTINGS.commitment_fee_ibadan_ngn, "1500");
  assert.equal(DEFAULT_STOREFRONT_SETTINGS.commitment_fee_outside_ngn, "2000");
  assert.equal(DEFAULT_STOREFRONT_SETTINGS.ibadan_delivery_fee_ngn, "1500");
  assert.equal(DEFAULT_STOREFRONT_SETTINGS.first_orders_promo_limit, "20");
  assert.equal(DEFAULT_STOREFRONT_SETTINGS.whatsapp_number, "08079239097");
});

test("a database row maps into form strings, including numeric columns sent as numbers", () => {
  const mapped = settingsFromRow({
    owner_name: "Akira",
    commitment_fee_ibadan_ngn: 1500,
    first_orders_promo_limit: 20,
    pod_coverage: "nationwide",
    pod_enabled: false,
    first_orders_gift_label: "",
    return_window_days_min: 3,
  });
  assert.equal(mapped.commitment_fee_ibadan_ngn, "1500");
  assert.equal(mapped.first_orders_promo_limit, "20");
  assert.equal(mapped.pod_coverage, "nationwide");
  assert.equal(mapped.pod_enabled, false);
  // An intentionally blank gift label must survive as blank, not fall back to the seed.
  assert.equal(mapped.first_orders_gift_label, "");
});

test("a partial or null row falls back to defaults rather than rendering undefined", () => {
  assert.deepEqual(settingsFromRow(null), DEFAULT_STOREFRONT_SETTINGS);
  const partial = settingsFromRow({ owner_name: "Ada" });
  assert.equal(partial.owner_name, "Ada");
  assert.equal(partial.commitment_fee_ibadan_ngn, "1500");
  // An unknown coverage value must not pass through to a radio group that cannot render it.
  assert.equal(settingsFromRow({ pod_coverage: "galaxy" }).pod_coverage, "ibadan_only");
});

test("only changed keys are sent so two operators do not clobber each other's cards", () => {
  const previous = form();
  const next = form({ owner_name: "Ada", pod_enabled: false });
  assert.deepEqual(changedSettings(next, previous), { owner_name: "Ada", pod_enabled: false });
  assert.deepEqual(changedSettings(previous, previous), {});
});

test("validation catches the values the database would reject", () => {
  const fields = (issues: { field: string }[]) => issues.map((issue) => issue.field).sort();

  assert.deepEqual(validateSettings(form()), []);
  assert.deepEqual(fields(validateSettings(form({ commitment_fee_ibadan_ngn: "" }))), ["commitment_fee_ibadan_ngn"]);
  assert.deepEqual(fields(validateSettings(form({ commitment_fee_outside_ngn: "1,500" }))), [
    "commitment_fee_outside_ngn",
  ]);
  assert.deepEqual(fields(validateSettings(form({ commitment_fee_outside_ngn: "-5" }))), [
    "commitment_fee_outside_ngn",
  ]);
  // The table constraint is `max >= min`; a shorter maximum must be caught first.
  assert.deepEqual(fields(validateSettings(form({ return_window_days_max: "1" }))), ["return_window_days_max"]);
  assert.deepEqual(fields(validateSettings(form({ return_window_days_min: "0", return_window_days_max: "5" }))), [
    "return_window_days_min",
  ]);
  assert.deepEqual(fields(validateSettings(form({ ibadan_cutoff_hour: "24" }))), ["ibadan_cutoff_hour"]);
  assert.deepEqual(fields(validateSettings(form({ first_orders_promo_limit: "-1" }))), ["first_orders_promo_limit"]);
  assert.deepEqual(fields(validateSettings(form({ whatsapp_number: "123" }))), ["whatsapp_number"]);
  assert.deepEqual(fields(validateSettings(form({ owner_name: "  " }))), ["owner_name"]);
  // Decimals are allowed for money.
  assert.deepEqual(validateSettings(form({ ibadan_delivery_fee_ngn: "1750.50" })), []);
});

test("the WhatsApp link is internationalised and pre-fills the message", () => {
  assert.equal(whatsappLink("08079239097"), "https://wa.me/2348079239097");
  assert.equal(whatsappLink("0807 923 9097"), "https://wa.me/2348079239097");
  assert.equal(whatsappLink("+2348079239097"), "https://wa.me/2348079239097");
  assert.equal(whatsappLink("2348079239097"), "https://wa.me/2348079239097");
  assert.match(whatsappLink("08079239097", "Hello there"), /\?text=Hello%20there$/);
});

test("the promo counter reads the same way the storefront's RPC counts", () => {
  assert.equal(promoState(true, 6, 20).label, "6 / 20 Promo Orders Used — 14 Spots Remaining");
  assert.equal(promoState(true, 19, 20).label, "19 / 20 Promo Orders Used — 1 Spot Remaining");
  assert.equal(promoState(true, 20, 20).label, "Promo Auto-Completed (20/20)");
  assert.match(promoState(false, 6, 20).label, /^Promo is OFF/);
  // Raising the limit past the current count revives the promo, which is the point of
  // making the limit editable.
  assert.equal(promoState(true, 20, 50).remaining, 30);
  // A limit of zero can never award a perk.
  assert.equal(promoState(true, 0, 0).exhausted, true);
});

test("promo progress is clamped for the meter", () => {
  assert.equal(promoPercent(promoState(true, 0, 20)), 0);
  assert.equal(promoPercent(promoState(true, 10, 20)), 50);
  assert.equal(promoPercent(promoState(true, 50, 20)), 100);
  assert.equal(promoPercent(promoState(true, 0, 0)), 100);
});
