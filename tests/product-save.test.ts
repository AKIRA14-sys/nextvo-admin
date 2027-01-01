import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPreorderConfig,
  buildPreorderRpcConfig,
  buildPrivatePreorderCosts,
  preorderNoticePreview,
  PUBLIC_PREORDER_COLUMNS,
  toStorefrontPreorderResponse,
  getProductSlugError,
  getProductSaveError,
  isProductSaveRollbackError,
  normalizeProductImageForSave,
  slugifyProduct,
  type PreorderSaveInput,
} from "../src/lib/product-save";

const preorderInput: PreorderSaveInput = {
  isPreorder: true,
  accepting: true,
  minDays: "10",
  maxDays: "20",
  message: "  Ships from overseas.  ",
  supplierCost: "8500",
  shippingCost: "3238",
};

test("product slugs are generated within the contract and manually invalid values are rejected", () => {
  assert.equal(slugifyProduct("Wireless Bluetooth Earbuds"), "wireless-bluetooth-earbuds");
  const generated = slugifyProduct(`Product ${"a".repeat(150)}`);
  assert.equal(generated.length, 120);
  assert.equal(getProductSlugError(generated), null);
  assert.equal(getProductSlugError("wireless-bluetooth-earbuds"), null);
  assert.match(getProductSlugError("") ?? "", /Enter a product/);
  assert.match(getProductSlugError("Bad_Slug") ?? "", /lowercase letters/);
  assert.match(getProductSlugError("a".repeat(121)) ?? "", /120 characters/);
});

test("in-stock saves send only mode and a forced-off switch, preserving dormant saved values", () => {
  assert.deepEqual(
    buildPreorderRpcConfig({
      ...preorderInput,
      isPreorder: false,
      accepting: true,
      minDays: "not-a-number",
      maxDays: "-4",
      message: "stale customer copy",
      supplierCost: "-100",
      shippingCost: "not-a-number",
    }),
    {
      fulfilment_type: "in_stock",
      preorder_enabled: false,
    },
  );
});

test("pre-order config is camelCase internally and maps exactly at the RPC boundary", () => {
  const config = buildPreorderConfig(preorderInput);
  assert.deepEqual(config, {
    fulfilmentType: "pre_order",
    preorderEnabled: true,
    deliveryMinDays: 10,
    deliveryMaxDays: 20,
    preorderMessage: "Ships from overseas.",
  });
  assert.deepEqual(buildPreorderRpcConfig({ ...preorderInput, supplierCost: "0", shippingCost: "" }), {
    fulfilment_type: "pre_order",
    preorder_enabled: true,
    preorder_delivery_min_days: 10,
    preorder_delivery_max_days: 20,
    preorder_message: "Ships from overseas.",
    preorder_supplier_cost_ngn: 0,
    preorder_supplier_shipping_cost_ngn: null,
  });
  assert.equal(buildPreorderRpcConfig({ ...preorderInput, accepting: false }).preorder_enabled, false);
});

test("private costs stay separate from the exact public Storefront response", () => {
  const config = buildPreorderConfig(preorderInput);
  assert.deepEqual(buildPrivatePreorderCosts(preorderInput), {
    supplierCostNgn: 8500,
    supplierShippingCostNgn: 3238,
  });
  const publicResponse = toStorefrontPreorderResponse(config);
  assert.deepEqual(publicResponse, {
    fulfilment_type: "pre_order",
    preorder_enabled: true,
    preorder_delivery_min_days: 10,
    preorder_delivery_max_days: 20,
    preorder_message: "Ships from overseas.",
  });
  assert.deepEqual(PUBLIC_PREORDER_COLUMNS, [
    "fulfilment_type",
    "preorder_enabled",
    "preorder_delivery_min_days",
    "preorder_delivery_max_days",
    "preorder_message",
  ]);
  assert.doesNotMatch(JSON.stringify(publicResponse), /supplier|shipping_cost|profit/i);
});

test("pre-order validation rejects invalid windows, costs and messages", () => {
  for (const minDays of ["-1", "0", "1.5", ""]) {
    assert.throws(() => buildPreorderConfig({ ...preorderInput, minDays }), /required|at least 1|whole number/);
  }
  assert.throws(() => buildPreorderConfig({ ...preorderInput, maxDays: "0" }), /at least 1/);
  assert.throws(() => buildPreorderConfig({ ...preorderInput, minDays: "21", maxDays: "20" }), /greater than or equal/);
  assert.throws(() => buildPreorderConfig({ ...preorderInput, minDays: "2147483648" }), /no greater than/);
  assert.throws(() => buildPreorderConfig({ ...preorderInput, minDays: "10.0000000000000001" }), /whole number/);
  assert.throws(() => buildPreorderConfig({ ...preorderInput, minDays: "0x10" }), /whole number/);
  assert.throws(() => buildPreorderRpcConfig({ ...preorderInput, supplierCost: "-1" }), /non-negative/);
  assert.throws(() => buildPreorderRpcConfig({ ...preorderInput, shippingCost: "Infinity" }), /non-negative/);
  assert.throws(() => buildPreorderRpcConfig({ ...preorderInput, supplierCost: "1.234" }), /two decimal places/);
  assert.throws(
    () => buildPreorderRpcConfig({ ...preorderInput, supplierCost: "1.2300000000000001" }),
    /two decimal places/,
  );
  assert.throws(() => buildPreorderRpcConfig({ ...preorderInput, supplierCost: "0x10" }), /non-negative/);
  assert.throws(() => buildPreorderRpcConfig({ ...preorderInput, supplierCost: "10000000000" }), /database NGN limit/);
  assert.equal(
    buildPreorderRpcConfig({ ...preorderInput, supplierCost: "1.2300", minDays: "1e1", maxDays: "2e1" })
      .preorder_supplier_cost_ngn,
    1.23,
  );
  assert.throws(() => buildPreorderConfig({ ...preorderInput, message: "x".repeat(1001) }), /1000 characters/);
});

test("the customer notice preview follows mode, accepting state, message and estimates", () => {
  assert.match(preorderNoticePreview(preorderInput), /Ships from overseas.*10–20 days/);
  assert.match(preorderNoticePreview({ ...preorderInput, message: "" }), /Estimated delivery: 10–20 days/);
  assert.match(preorderNoticePreview({ ...preorderInput, accepting: false }), /paused/);
  assert.match(preorderNoticePreview({ ...preorderInput, isPreorder: false }), /In-stock/);
  assert.match(preorderNoticePreview({ ...preorderInput, minDays: "1.5" }), /enter a valid delivery window/);
  assert.doesNotMatch(preorderNoticePreview(preorderInput), /8500|3238|profit/i);
});

test("save errors distinguish audit, missing function, slug, ID and permission failures", () => {
  assert.match(
    getProductSaveError({ code: "42P01", message: 'relation "nextvo_product_audit" does not exist' }),
    /audit database dependency/,
  );
  assert.match(getProductSaveError({ code: "PGRST202", message: "Could not find the function" }), /save function/);
  assert.match(
    getProductSaveError({ code: "42883", message: "function nextvo_admin_save_product does not exist" }),
    /save function/,
  );
  assert.match(
    getProductSaveError({
      code: "23505",
      message: 'duplicate key value violates unique constraint "products_slug_key"',
    }),
    /slug already exists/,
  );
  assert.match(
    getProductSaveError({ code: "23505", message: 'duplicate key value violates unique constraint "products_pkey"' }),
    /product ID/,
  );
  assert.match(getProductSaveError({ code: "42501", message: "permission denied" }), /Administrator permission/);
  assert.match(
    getProductSaveError({ code: "42501", message: "permission denied for table products" }),
    /owner privileges/,
  );
  assert.match(
    getProductSaveError({ code: "P0001", message: "Published product slug cannot be changed" }),
    /no public URL was changed/,
  );
});

test("unknown database errors retain developer details and transport errors stay uncertain", () => {
  const message = getProductSaveError({
    code: "42703",
    message: "column does not exist",
    details: "The editor sent an unverified column name.",
    hint: "Check the migration field names.",
  });
  assert.match(message, /column does not exist/);
  assert.match(message, /unverified column name/);
  assert.match(message, /Check the migration field names/);
  assert.equal(isProductSaveRollbackError({ code: "42703" }), true);
  assert.equal(isProductSaveRollbackError({ code: "23505" }), true);
  assert.equal(isProductSaveRollbackError({ code: "P0001" }), true);
  assert.equal(isProductSaveRollbackError({ code: "PGRST202" }), true);
  assert.equal(isProductSaveRollbackError(new TypeError("fetch failed")), false);
  assert.equal(isProductSaveRollbackError({ code: "ECONNRESET" }), false);
  assert.equal(isProductSaveRollbackError({ code: "ECONN" }), false);
  assert.equal(isProductSaveRollbackError({ code: "FETCH" }), false);
});

test("RPC image normalization prefers permanent uploads and never emits blob URLs", () => {
  const normalized = normalizeProductImageForSave({
    url: "blob:temporary-preview",
    uploadedUrl: "https://images.example.test/original.jpg",
    cardUrl: "blob:temporary-card",
    cardUploadedUrl: "https://images.example.test/card.jpg",
    backgroundOptions: [
      {
        url: "blob:background-preview",
        uploadedUrl: "https://images.example.test/background.jpg",
        cardUrl: "https://images.example.test/background-card.jpg",
      },
    ],
  });
  assert.equal(normalized.url, "https://images.example.test/original.jpg");
  assert.equal(normalized.cardUrl, "https://images.example.test/card.jpg");
  assert.equal(normalized.backgroundOptions?.[0]?.url, "https://images.example.test/background.jpg");
  assert.equal(
    normalizeProductImageForSave({ url: "https://images.example.test/external.jpg" }).url,
    "https://images.example.test/external.jpg",
  );
  assert.throws(() => normalizeProductImageForSave({ url: "blob:temporary-preview" }), /has not been uploaded/);
  assert.throws(
    () => normalizeProductImageForSave({ url: "https://images.example.test/old.jpg", file: new File([], "new.jpg") }),
    /has not finished uploading/,
  );
});
