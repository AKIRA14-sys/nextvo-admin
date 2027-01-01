import assert from "node:assert/strict";
import test from "node:test";
import { PRODUCT_HANDOFF_SCHEMA, validateProductHandoffPayload } from "../src/lib/product-handoff";

const now = Date.parse("2026-11-14T12:00:00.000Z");

function payload(sourceUrl: string, imageUrl = "https://images.example-cdn.com/item.jpg") {
  return {
    schema: PRODUCT_HANDOFF_SCHEMA,
    draft_id: "12345678-1234-1234-1234-123456789012",
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 10 * 60 * 1000).toISOString(),
    sources: [
      {
        url: sourceUrl,
        captured_at: new Date(now).toISOString(),
        images: [imageUrl],
      },
    ],
    product: { images: [imageUrl] },
  };
}

test("handoff accepts public supplier hosts and preserves safe image URLs", () => {
  const result = validateProductHandoffPayload(payload("https://www.jumia.com.ng/product"), now);
  assert.ok(result);
  assert.equal(result.sources[0].supplier_host, "www.jumia.com.ng");
  assert.deepEqual(result.sources[0].images, ["https://images.example-cdn.com/item.jpg"]);
});

test("handoff rejects loopback, private, link-local, and local-name source hosts", () => {
  for (const sourceUrl of [
    "http://127.0.0.1/product",
    "http://127.1/product",
    "http://10.0.0.7/product",
    "http://192.168.1.4/product",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/product",
    "http://localhost/product",
    "http://router.local/product",
  ]) {
    assert.equal(validateProductHandoffPayload(payload(sourceUrl), now), null, sourceUrl);
  }
});

test("handoff drops non-public image destinations even when the source itself is public", () => {
  const result = validateProductHandoffPayload(
    payload("https://www.jumia.com.ng/product", "https://192.168.1.2/photo.jpg"),
    now,
  );
  assert.ok(result);
  assert.deepEqual(result.sources[0].images, []);
  assert.deepEqual(result.product.images, []);
});

function payloadWithPreorder(preorder: unknown) {
  const base = payload("https://www.jumia.com.ng/product");
  return { ...base, product: { ...base.product, preorder } };
}

test("handoff uses the canonical camelCase pre-order contract and keeps accepting independent", () => {
  const result = validateProductHandoffPayload(
    payloadWithPreorder({
      fulfilmentType: "pre_order",
      accepting: false,
      deliveryMinDays: 1,
      deliveryMaxDays: 9,
      preorderMessage: "Custom customer copy",
      supplierCostNgn: 0,
      supplierShippingCostNgn: 125.5,
    }),
    now,
  );
  assert.ok(result);
  assert.deepEqual(result.product.preorder, {
    fulfilmentType: "pre_order",
    accepting: false,
    deliveryMinDays: 1,
    deliveryMaxDays: 9,
    preorderMessage: "Custom customer copy",
    supplierCostNgn: 0,
    supplierShippingCostNgn: 125.5,
  });
});

test("legacy snake_case handoffs remain readable without rounding invalid estimates", () => {
  const legacy = validateProductHandoffPayload(
    payloadWithPreorder({
      is_preorder: true,
      min_days: 10,
      max_days: 20,
      message: "Legacy copy",
      supplier_cost: 8500,
      shipping_cost: 3238,
    }),
    now,
  );
  assert.ok(legacy);
  assert.equal(legacy.product.preorder?.fulfilmentType, "pre_order");
  assert.equal(legacy.product.preorder?.accepting, true);
  assert.equal(legacy.product.preorder?.deliveryMinDays, 10);
  assert.equal(legacy.product.preorder?.supplierCostNgn, 8500);

  const invalid = validateProductHandoffPayload(
    payloadWithPreorder({ is_preorder: true, min_days: 1.5, max_days: 0 }),
    now,
  );
  assert.ok(invalid);
  // Invalid active-preorder values remain visible for editor validation; they are
  // not rounded or silently converted to blank/unknown values.
  assert.equal(invalid.product.preorder?.deliveryMinDays, 1.5);
  assert.equal(invalid.product.preorder?.deliveryMaxDays, 0);

  const canonicalWins = validateProductHandoffPayload(
    payloadWithPreorder({ fulfilmentType: "in_stock", is_preorder: true, accepting: true }),
    now,
  );
  assert.ok(canonicalWins);
  assert.equal(canonicalWins.product.preorder?.fulfilmentType, "in_stock");
  assert.equal(canonicalWins.product.preorder?.accepting, false);
});

test("invalid canonical handoff modes are rejected and malformed accepting values stay paused", () => {
  const invalidMode = validateProductHandoffPayload(
    payloadWithPreorder({ fulfilmentType: "PRE_ORDER", accepting: true }),
    now,
  );
  assert.equal(invalidMode, null);

  const invalidAccepting = validateProductHandoffPayload(
    payloadWithPreorder({ fulfilmentType: "pre_order", accepting: "yes" }),
    now,
  );
  assert.ok(invalidAccepting);
  assert.equal(invalidAccepting.product.preorder?.accepting, false);

  const legacyAccepting = validateProductHandoffPayload(
    payloadWithPreorder({ is_preorder: true, preorder_enabled: false }),
    now,
  );
  assert.ok(legacyAccepting);
  assert.equal(legacyAccepting.product.preorder?.accepting, false);
});

test("handoff does not round money or silently erase malformed active values", () => {
  const precise = validateProductHandoffPayload(
    payloadWithPreorder({ fulfilmentType: "pre_order", supplierCostNgn: 125.555 }),
    now,
  );
  assert.ok(precise);
  assert.equal(precise.product.preorder?.supplierCostNgn, 125.555);

  const preciseText = "125.5500000000000001";
  const preciseStrings = validateProductHandoffPayload(
    payloadWithPreorder({
      fulfilmentType: "pre_order",
      deliveryMinDays: "10.0000000000000001",
      supplierCostNgn: preciseText,
    }),
    now,
  );
  assert.ok(preciseStrings);
  assert.equal(preciseStrings.product.preorder?.deliveryMinDays, "10.0000000000000001");
  assert.equal(preciseStrings.product.preorder?.supplierCostNgn, preciseText);

  for (const preorder of [
    { fulfilmentType: "pre_order", deliveryMinDays: { value: 10 } },
    { fulfilmentType: "pre_order", supplierCostNgn: [125] },
    { fulfilmentType: "pre_order", preorderMessage: { text: "copy" } },
    { fulfilmentType: "pre_order", deliveryMaxDays: Number.POSITIVE_INFINITY },
    { fulfilmentType: "pre_order", deliveryMaxDays: "Infinity" },
    { fulfilmentType: "pre_order", supplierCostNgn: "NaN" },
  ]) {
    assert.equal(validateProductHandoffPayload(payloadWithPreorder(preorder), now), null);
  }

  // Dormant in-stock values are not a customer promise and need not be cast or
  // retained; a canonical in-stock mode still wins over legacy flags.
  const dormant = validateProductHandoffPayload(
    payloadWithPreorder({ fulfilmentType: "in_stock", deliveryMinDays: { stale: true } }),
    now,
  );
  assert.ok(dormant);
  assert.equal(dormant.product.preorder?.deliveryMinDays, null);
  assert.equal(dormant.product.preorder?.accepting, false);
});
