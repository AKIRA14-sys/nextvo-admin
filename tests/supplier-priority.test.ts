import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  classifySourcing,
  prioritiseBySourcing,
  signalsFromMatch,
  SOURCING_TIER_LABELS,
} from "../src/lib/server/suppliers/priority";

/**
 * Sourcing priorities: Ibadan in-stock first, then other Nigerian sellers, then
 * international, and — the rule that keeps this honest — a seller that published no
 * location is `unknown` and stays last. The platform being Nigerian is not evidence
 * about a seller, so it must never promote a silent card.
 */

test("Ibadan seller with published stock outranks everything", () => {
  assert.equal(
    classifySourcing({ location: "Ibadan, Oyo", country: "Nigeria", stockStatus: "in_stock" }),
    "ibadan_high_stock",
  );
});

test("Ibadan without in-stock evidence is ordinary Nigerian, not high-stock", () => {
  assert.equal(classifySourcing({ location: "Ibadan", stockStatus: "unknown" }), "nigeria");
  assert.equal(classifySourcing({ location: "Ibadan", stockStatus: "out_of_stock" }), "nigeria");
  assert.equal(classifySourcing({ location: "Ibadan" }), "nigeria");
});

test("other Nigerian locations classify as nigeria from published signals", () => {
  assert.equal(classifySourcing({ location: "Lagos", stockStatus: "in_stock" }), "nigeria");
  assert.equal(classifySourcing({ location: null, country: "Nigeria" }), "nigeria");
  assert.equal(classifySourcing({ location: "Port Harcourt" }), "nigeria");
});

test("known non-Nigerian places classify as international", () => {
  assert.equal(classifySourcing({ location: "Yiwu, Zhejiang" }), "international");
  assert.equal(classifySourcing({ location: null, country: "India" }), "international");
  assert.equal(classifySourcing({ location: "Accra" }), "international");
});

test("no published location is unknown — never assumed Nigerian, never assumed foreign", () => {
  assert.equal(classifySourcing({ location: null, country: null }), "unknown");
  assert.equal(classifySourcing({ location: "", country: "" }), "unknown");
  assert.equal(classifySourcing({ location: "somewhere unspecified" }), "unknown");
  // An out-of-stock Ibadan card still classifies by place, not by stock, and a
  // stockless silent card stays unknown even when stock says in_stock.
  assert.equal(classifySourcing({ location: null, country: null, stockStatus: "in_stock" }), "unknown");
});

test("the sort is stable inside a tier and orders tiers correctly", () => {
  const rows = [
    { id: "silent", signals: { location: null, country: null } },
    { id: "china", signals: { location: "Guangzhou", country: null, stockStatus: "in_stock" } },
    { id: "lagos", signals: { location: "Lagos", stockStatus: "in_stock" } },
    { id: "ibadan-a", signals: { location: "Ibadan", stockStatus: "in_stock" } },
    { id: "ibadan-b", signals: { location: "Ibadan North", stockStatus: "in_stock" } },
    { id: "ghana", signals: { location: "Accra", country: null } },
  ];
  const ordered = prioritiseBySourcing(rows, (row) => classifySourcing(row.signals)).map((row) => row.id);
  assert.deepEqual(
    ordered,
    ["ibadan-a", "ibadan-b", "lagos", "china", "ghana", "silent"],
    "Ibadan in-stock (confidence order kept) → other Nigerian → international → unknown",
  );
});

test("signalsFromMatch reads the nested match shape the research route selects", () => {
  const row = {
    id: "m1",
    supplier_product: [
      {
        stock_status: "in_stock",
        supplier: [{ name: "Seller", location: "Ibadan", country: "Nigeria" }],
      },
    ],
  };
  assert.deepEqual(signalsFromMatch(row), { location: "Ibadan", country: "Nigeria", stockStatus: "in_stock" });
  assert.deepEqual(signalsFromMatch({ supplier_product: null }), { location: null, country: null, stockStatus: null });
  assert.deepEqual(signalsFromMatch(null), { location: null, country: null, stockStatus: null });
});

test("every tier has a reader-facing label", () => {
  for (const tier of ["ibadan_high_stock", "nigeria", "international", "unknown"] as const) {
    assert.ok(SOURCING_TIER_LABELS[tier].length > 0, `${tier} needs a label`);
  }
});

test("the research route sorts matches through the priority function", () => {
  const route = readFileSync("src/app/api/suppliers/research/route.ts", "utf8");
  assert.match(route, /prioritiseBySourcing\(/, "the route must order by sourcing tier");
  assert.match(route, /classifySourcing\(signalsFromMatch\(row\)\)/, "classification uses published signals only");
  assert.match(route, /order\("confidence"/, "confidence still orders inside a tier");
});
