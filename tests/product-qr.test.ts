import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProductQr,
  isValidProductSlug,
  productIdentityUrl,
  productPaymentUrl,
  qrStorefrontOrigin,
} from "../src/lib/qr";

/**
 * The permanent QR system. What matters: the same product always yields the same two
 * destinations (so the printed code never changes under a customer), the payment code
 * carries no amount and no transaction reference (so nothing in it can be manipulated
 * or go stale), and a product without a valid slug refuses to generate a code instead
 * of printing one that points nowhere.
 */

const ORIGIN = "https://nextvo-shop.vercel.app";

test("identity and payment URLs are the canonical storefront destinations", () => {
  assert.equal(productIdentityUrl(ORIGIN, "wireless-gaming-mouse"), `${ORIGIN}/products/wireless-gaming-mouse`);
  assert.equal(productPaymentUrl(ORIGIN, "wireless-gaming-mouse"), `${ORIGIN}/pay/wireless-gaming-mouse`);
});

test("the same slug always produces the same URLs — QR input is deterministic", () => {
  const first = productIdentityUrl(ORIGIN, "nike-air-max-90");
  const second = productIdentityUrl(ORIGIN, "nike-air-max-90");
  assert.equal(first, second);
  assert.equal(productPaymentUrl(ORIGIN, "nike-air-max-90"), productPaymentUrl(ORIGIN, "nike-air-max-90"));
});

test("the payment QR embeds no amount and no transaction reference", () => {
  const url = productPaymentUrl(ORIGIN, "wireless-gaming-mouse");
  assert.ok(!/\d{4,}/.test(url.replace("https", "")), "no long number that could be a reference");
  assert.ok(!/amount|ref|tx|ngn|price/i.test(url), "no amount/reference parameters");
  assert.equal(url, `${ORIGIN}/pay/wireless-gaming-mouse`);
});

test("a missing or invalid slug refuses to generate instead of pointing nowhere", () => {
  for (const bad of ["", "   ", "Not A Slug", "UPPER", "-lead", "trail-", "a".repeat(121)]) {
    assert.equal(isValidProductSlug(bad), false, `expected invalid: ${JSON.stringify(bad)}`);
    assert.throws(() => productIdentityUrl(ORIGIN, bad), /slug/i);
    assert.throws(() => productPaymentUrl(ORIGIN, bad), /slug/i);
  }
  assert.ok(isValidProductSlug("wireless-gaming-mouse"));
  assert.ok(isValidProductSlug("nike-air-max-90-2026"));
});

test("an unconfigured storefront refuses to generate rather than printing a relative link", () => {
  for (const origin of ["", "   ", null, undefined]) {
    assert.throws(() => productIdentityUrl(origin as string, "valid-slug"), /Storefront URL/i);
  }
});

test("the origin normaliser accepts bare hosts and strips trailing slashes", () => {
  assert.equal(qrStorefrontOrigin("nextvo-shop.vercel.app"), "https://nextvo-shop.vercel.app");
  assert.equal(qrStorefrontOrigin("https://nextvo-shop.vercel.app/"), "https://nextvo-shop.vercel.app");
  assert.equal(qrStorefrontOrigin("https://nextvo-shop.vercel.app///"), "https://nextvo-shop.vercel.app");
  assert.equal(qrStorefrontOrigin(null), "");
});

test("buildProductQr renders both PNGs as data URLs from the canonical URLs", async () => {
  const result = await buildProductQr(ORIGIN, "wireless-gaming-mouse");
  assert.equal(result.identityUrl, `${ORIGIN}/products/wireless-gaming-mouse`);
  assert.equal(result.paymentUrl, `${ORIGIN}/pay/wireless-gaming-mouse`);
  assert.match(result.identityQr, /^data:image\/png;base64,/);
  assert.match(result.paymentQr, /^data:image\/png;base64,/);
  assert.notEqual(result.identityQr, result.paymentQr, "different destinations must be different codes");
});

test("regenerating for the same product yields byte-identical QR images", async () => {
  const first = await buildProductQr(ORIGIN, "stable-product");
  const second = await buildProductQr(ORIGIN, "stable-product");
  assert.equal(first.identityQr, second.identityQr, "edits that keep the slug cannot change the printed code");
  assert.equal(first.paymentQr, second.paymentQr);
});
