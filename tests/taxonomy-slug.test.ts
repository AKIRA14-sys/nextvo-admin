import assert from "node:assert/strict";
import test from "node:test";
import { uniqueTaxonomySlug } from "../src/lib/taxonomy-slug";

test("a free slug is returned unchanged", () => {
  assert.equal(uniqueTaxonomySlug("Home & Kitchen", ["electronics", "fashion"]), "home-kitchen");
});

test("a duplicate slug is suffixed deterministically", () => {
  const taken = ["home-kitchen", "home-kitchen-2"];
  assert.equal(uniqueTaxonomySlug("Home & Kitchen", taken), "home-kitchen-3");
  // Same input, same answer: re-running an add must not churn slugs.
  assert.equal(uniqueTaxonomySlug("Home & Kitchen", taken), "home-kitchen-3");
});

test("slugs that normalise to nothing fall back to a usable value", () => {
  assert.equal(uniqueTaxonomySlug("无线蓝牙耳机", []), "category");
  assert.equal(uniqueTaxonomySlug("无线蓝牙耳机", ["category"]), "category-2");
});

test("empty, null and case-variant taken slugs are handled", () => {
  assert.equal(uniqueTaxonomySlug("Toys", [null, undefined, "", "TOYS"]), "toys-2");
  assert.throws(() => uniqueTaxonomySlug("Toys", ["toys", ...Array.from({ length: 998 }, (_, i) => `toys-${i + 2}`)]));
});
