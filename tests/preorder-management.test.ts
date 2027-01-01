import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildPreorderSettings,
  DEFAULT_PREORDER_MESSAGE,
  DEFAULT_PREORDER_THRESHOLD,
  estimatedGrossProfit,
  isPreorderProductFilter,
  isPreorderProductSort,
  normalizePreorderThreshold,
  PREORDER_PRODUCT_FILTERS,
  preorderThresholdFromRows,
  sanitizePreorderSearch,
  thresholdState,
  totalSupplierCost,
  validateStockConversion,
} from "../src/lib/preorder";
import { createProductHandoff, validateProductHandoffPayload } from "../src/lib/product-handoff";

/**
 * Pre-order product management — the parts that do not need a database.
 *
 * The SQL side (capture, confirmation, the counts view, the guarded writers) is proved
 * against real Postgres in tests/sql/db-preorder*.test.ts. What is checked here is the
 * layer above it: the rules that must be identical on every screen, the handoff that
 * carries configuration from the importer to the editor, and the source contracts of the
 * page and the API — including the things they must never do.
 */

const read = (path: string) => readFileSync(path, "utf8");

// -------------------------------------------------------------------------------------
// Threshold
// -------------------------------------------------------------------------------------

test("the threshold is clamped to a safe integer and never invented", () => {
  assert.equal(normalizePreorderThreshold(5), 5);
  assert.equal(normalizePreorderThreshold("8"), 8, "a stored string still counts");
  assert.equal(normalizePreorderThreshold(4.6), 5, "rounded, not truncated");
  assert.equal(normalizePreorderThreshold(0), 1, "zero would make every product instantly reached");
  assert.equal(normalizePreorderThreshold(-3), 1);
  assert.equal(normalizePreorderThreshold(99999), 1000);
  assert.equal(normalizePreorderThreshold("not a number"), DEFAULT_PREORDER_THRESHOLD);
  assert.equal(normalizePreorderThreshold(undefined), DEFAULT_PREORDER_THRESHOLD);
  assert.equal(normalizePreorderThreshold(null), DEFAULT_PREORDER_THRESHOLD);
});

test("an unreadable settings table degrades to the documented default", () => {
  assert.equal(preorderThresholdFromRows(null), DEFAULT_PREORDER_THRESHOLD);
  assert.equal(preorderThresholdFromRows(undefined), DEFAULT_PREORDER_THRESHOLD);
  assert.equal(preorderThresholdFromRows([]), DEFAULT_PREORDER_THRESHOLD);
  assert.equal(
    preorderThresholdFromRows([{ key: "general", value: { low_stock_threshold: 9 } }]),
    DEFAULT_PREORDER_THRESHOLD,
  );
  assert.equal(preorderThresholdFromRows([{ key: "preorder", value: { sales_threshold: 12 } }]), 12);
  assert.equal(preorderThresholdFromRows([{ key: "preorder", value: "corrupt" }]), DEFAULT_PREORDER_THRESHOLD);
});

test("saving the threshold preserves the rest of the settings row", () => {
  const result = buildPreorderSettings(7, { sales_threshold: 5, something_else: "kept" }) as Record<string, unknown>;
  assert.equal(result.sales_threshold, 7);
  assert.equal(result.something_else, "kept", "an unrelated setting is not dropped");
  assert.equal((buildPreorderSettings(2, null) as Record<string, unknown>).sales_threshold, 2);
  assert.equal(
    (buildPreorderSettings(99999, undefined) as Record<string, unknown>).sales_threshold,
    1000,
    "clamped on write too",
  );
});

test("threshold state distinguishes reached, approaching and none", () => {
  assert.equal(thresholdState(5, 5), "reached");
  assert.equal(thresholdState(6, 5), "reached");
  assert.equal(thresholdState(4, 5), "approaching", "one below");
  assert.equal(thresholdState(3, 5), "approaching", "two below — the window is two wide");
  assert.equal(thresholdState(2, 5), "none", "three below is not approaching");
  assert.equal(thresholdState(0, 5), "none");
  assert.equal(thresholdState(1, 1), "reached", "a threshold of one is reached by the first order");
  assert.equal(thresholdState(NaN, 5), "none", "an unknown count is never treated as reached");
  assert.equal(thresholdState(-4, 5), "none");
});

// -------------------------------------------------------------------------------------
// Money
// -------------------------------------------------------------------------------------

test("an unknown cost stays unknown instead of becoming zero", () => {
  assert.equal(totalSupplierCost(null, null), null, "no inputs at all means unknown, not free");
  assert.equal(totalSupplierCost("", ""), null, "empty form fields are unknown too");
  assert.equal(totalSupplierCost(undefined, undefined), null);
  assert.equal(totalSupplierCost(-5, 10), null, "a negative cost is not a cost");
  assert.equal(totalSupplierCost(8500, null), 8500, "one known input is still a total");
  assert.equal(totalSupplierCost(null, 3238), 3238);
  assert.equal(totalSupplierCost(8500, 3238), 11738, "the brief's example");
  assert.equal(totalSupplierCost("8500", "3238"), 11738, "form strings are accepted");
});

test("estimated gross profit is price minus total, and null when either side is unknown", () => {
  assert.equal(estimatedGrossProfit(21999, 11738), 10261, "the brief's example: 21999 − 11738");
  assert.equal(estimatedGrossProfit(21999, null), null, "unknown cost means unknown profit — never the full price");
  assert.equal(estimatedGrossProfit(null, 11738), null, "unknown price means unknown profit");
  assert.equal(estimatedGrossProfit("", 11738), null);
  assert.equal(estimatedGrossProfit(100, 500), -400, "a real loss is reported, not clamped to zero");
  assert.equal(estimatedGrossProfit(21999.999, 11738), 10262, "rounded to whole kobo");
});

// -------------------------------------------------------------------------------------
// Conversion guard
// -------------------------------------------------------------------------------------

test("the conversion refuses anything that is not an explicit arrival with a real count", () => {
  assert.deepEqual(validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: 12 }), {
    ok: true,
    stockQuantity: 12,
  });
  assert.deepEqual(validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: "12" }), {
    ok: true,
    stockQuantity: 12,
  });

  const noConfirm = validateStockConversion({ confirmPhysicalArrival: false, stockQuantity: 12 });
  assert.equal(noConfirm.ok, false);
  assert.match((noConfirm as { error: string }).error, /physical stock has arrived/);

  const missingConfirm = validateStockConversion({ confirmPhysicalArrival: undefined, stockQuantity: 12 });
  assert.equal(missingConfirm.ok, false, "an absent confirmation is not a confirmation");

  const zero = validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: 0 });
  assert.equal(zero.ok, false, "zero units is not an arrival");
  assert.match((zero as { error: string }).error, /zero units is not a conversion/);

  const negative = validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: -3 });
  assert.equal(negative.ok, false);

  const fractional = validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: 2.5 });
  assert.equal(fractional.ok, false, "you cannot receive half a unit");

  const notANumber = validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: "twelve" });
  assert.equal(notANumber.ok, false);

  const absurd = validateStockConversion({ confirmPhysicalArrival: true, stockQuantity: 5_000_000 });
  assert.equal(absurd.ok, false, "a clearly wrong quantity is refused rather than recorded");
});

// -------------------------------------------------------------------------------------
// Filters, sorting and search
// -------------------------------------------------------------------------------------

test("the filter and sort vocabularies are closed", () => {
  assert.deepEqual(
    [...PREORDER_PRODUCT_FILTERS],
    ["all", "preorder", "active_preorder", "disabled_preorder", "in_stock", "approaching"],
  );
  assert.equal(isPreorderProductFilter("preorder"), true);
  assert.equal(isPreorderProductFilter("everything"), false);
  assert.equal(isPreorderProductFilter(null), false);
  assert.equal(isPreorderProductSort("profit"), true);
  assert.equal(isPreorderProductSort("drop table"), false);
});

test("the search box cannot become a wildcard pattern or a query", () => {
  assert.equal(sanitizePreorderSearch("  50%   off  "), "50% off", "whitespace collapsed");
  assert.equal(sanitizePreorderSearch("a".repeat(500)).length, 120, "capped");
  assert.equal(sanitizePreorderSearch(null), "");
  assert.equal(sanitizePreorderSearch(42), "");
  // LIKE metacharacters are escaped again at the SQL boundary; sanitising keeps the raw
  // text intact so the escape step has something honest to escape.
  assert.equal(sanitizePreorderSearch("50_off"), "50_off");
});

// -------------------------------------------------------------------------------------
// Importer → editor handoff
// -------------------------------------------------------------------------------------

test("a pre-order handoff survives validation and malformed blocks are dropped", () => {
  const sources = [
    {
      url: "https://supplier-shop.com/product/1",
      supplier_host: "supplier-shop.com",
      captured_at: new Date().toISOString(),
      history_id: null,
      title: "Widget",
      brand: null,
      price: "12",
      currency: "USD",
      original_price: null,
      description: null,
      images: [],
      features: [],
      specifications: {},
      variations: [],
      sku: null,
      availability: null,
      category: null,
      seller: null,
    },
  ];

  const draft = createProductHandoff(
    sources,
    {
      title: "Widget",
      brand: null,
      description: null,
      supplier_reference_price: "12",
      supplier_reference_currency: "USD",
      sku: null,
      images: [],
      image_sources: {},
      features: [],
      specifications: {},
      variations: [],
      preorder: {
        fulfilmentType: "pre_order",
        accepting: true,
        deliveryMinDays: 10,
        deliveryMaxDays: 20,
        preorderMessage: "Ships from overseas.",
        supplierCostNgn: 8500,
        supplierShippingCostNgn: 3238,
      },
    },
    Date.now(),
  );
  assert.ok(draft, "the draft validates");
  assert.equal(draft?.product.preorder?.fulfilmentType, "pre_order");
  assert.equal(draft?.product.preorder?.deliveryMinDays, 10);
  assert.equal(draft?.product.preorder?.supplierCostNgn, 8500);

  // Round-trip through the same validator the editor uses.
  const roundTrip = validateProductHandoffPayload(JSON.parse(JSON.stringify(draft)), Date.now());
  assert.equal(roundTrip?.product.preorder?.deliveryMaxDays, 20);

  // A draft that says nothing about pre-order is still valid (older shares, manual entry).
  const withoutPreorder = createProductHandoff(sources, { title: "Plain", images: [] }, Date.now());
  assert.ok(withoutPreorder);
  assert.equal(withoutPreorder?.product.preorder, null);

  // A malformed block is dropped rather than trusted.
  const withGarbage = createProductHandoff(
    sources,
    { title: "Odd", images: [], preorder: { is_preorder: "yes", min_days: "soon", supplier_cost: -50 } },
    Date.now(),
  );
  assert.deepEqual(withGarbage?.product.preorder, {
    fulfilmentType: "in_stock",
    accepting: false,
    deliveryMinDays: null,
    deliveryMaxDays: null,
    preorderMessage: null,
    supplierCostNgn: null,
    supplierShippingCostNgn: null,
  });
});

// -------------------------------------------------------------------------------------
// Page and API source contracts
// -------------------------------------------------------------------------------------

test("the management page offers every filter and never reads a secret", () => {
  const page = read("src/app/(admin)/preorders/page.tsx");
  for (const label of [
    "All Pre-Order Products",
    "Active Pre-Order Products",
    "Disabled Pre-Order Products",
    "In-Stock Products",
    "Approaching threshold",
  ]) {
    assert.ok(page.includes(label), `the page offers the “${label}” filter`);
  }
  assert.ok(page.includes("Convert to In-Stock"), "a conversion action exists");
  assert.ok(page.includes("physical stock has arrived"), "and it demands the arrival confirmation");
  assert.ok(page.includes("Actual stock quantity received"), "and the real quantity");
  assert.ok(page.includes("estimated"), "profit is labelled estimated");
  assert.ok(!page.includes("process.env"), "no environment value is read in the browser");
  assert.ok(!page.includes("SUPABASE_SERVICE_ROLE"), "no service-role reference reaches the client");
  assert.ok(!page.includes("setEstimatedProfit"), "the page never writes a profit figure, only displays one");
});

test("the API is admin-gated, validates its inputs and fabricates nothing", () => {
  const route = read("src/app/api/preorders/route.ts");
  assert.ok(route.includes("isAuthorizedAdmin"), "both handlers check the session");
  assert.ok(route.includes("Administrator access required"), "and say so when it fails");
  assert.ok(route.includes("z.discriminatedUnion"), "the write actions are schema-validated");
  assert.ok(route.includes("confirm_physical_arrival"), "the conversion carries its confirmation");
  assert.ok(route.includes("validateStockConversion"), "and is re-checked in the domain rule, not only in zod");
  assert.ok(route.includes("nextvo_admin_convert_preorder_to_stock"), "conversion runs through the guarded function");
  assert.ok(route.includes("nextvo_admin_product_economics"), "economics come from the admin-only view");
  assert.ok(route.includes("nextvo_preorder_product_counts"), "counts come from the real counts view");
  assert.ok(route.includes("estimatedGrossProfit"), "profit is derived, never taken from the request");
  assert.ok(!route.includes("body.estimated_profit"), "no profit is ever read from the request body");
  assert.ok(!route.includes("SUPABASE_SERVICE_ROLE"), "the route uses the session client, not the service role");
  assert.ok(!route.includes("console.log"), "nothing is logged that could carry a cost or a key");
});

test("the default pre-order copy matches the brief", () => {
  assert.equal(DEFAULT_PREORDER_MESSAGE, "This product ships from overseas. Please allow 14-25 days for delivery.");
});
