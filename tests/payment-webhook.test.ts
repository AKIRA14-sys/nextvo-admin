import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  ledgerStatus,
  normalizeFlutterwaveEvent,
  normalizePaystackEvent,
  orderStatusForPayment,
  verifyFlutterwaveSignature,
  verifyPaystackSignature,
} from "../src/lib/server/payment-webhook";

const secret = "sk_test_secret";
const sign = (body: string) => createHmac("sha256", secret).update(body).digest("hex");

test("Paystack signatures are HMAC-SHA256 over the raw body", () => {
  const raw = JSON.stringify({ event: "charge.success", data: { reference: "abc" } });
  assert.equal(verifyPaystackSignature(raw, sign(raw), secret), true);
  // The signed body must be the exact bytes received: re-serialising reorders keys and
  // silently invalidates a legitimate webhook.
  assert.equal(
    verifyPaystackSignature(JSON.stringify({ data: { reference: "abc" }, event: "charge.success" }), sign(raw), secret),
    false,
  );
  assert.equal(verifyPaystackSignature(raw, "deadbeef", secret), false);
  assert.equal(verifyPaystackSignature(raw, null, secret), false);
  // No secret configured must never verify.
  assert.equal(verifyPaystackSignature(raw, sign(raw), ""), false);
});

test("timing-safe comparison rejects a truncated signature without throwing", () => {
  const raw = "{}";
  const valid = sign(raw);
  for (const candidate of [valid.slice(0, -1), `${valid}0`, ""]) {
    assert.doesNotThrow(() => verifyPaystackSignature(raw, candidate, secret));
    assert.equal(verifyPaystackSignature(raw, candidate, secret), false);
  }
});

test("Flutterwave compares a shared secret, not an HMAC", () => {
  assert.equal(verifyFlutterwaveSignature("flw_hash", "flw_hash"), true);
  assert.equal(verifyFlutterwaveSignature("wrong", "flw_hash"), false);
  assert.equal(verifyFlutterwaveSignature(null, "flw_hash"), false);
  assert.equal(verifyFlutterwaveSignature("flw_hash", ""), false);
});

test("Paystack kobo amounts become naira and only charge.success counts as paid", () => {
  const paid = normalizePaystackEvent({
    event: "charge.success",
    data: {
      id: 302961,
      reference: "T6858",
      amount: 250000,
      currency: "NGN",
      status: "success",
      paid_at: "2026-12-04T10:00:00.000Z",
      metadata: { order_id: "0b3b1f9e-6f4e-4a5a-9d6e-1c2b3a4d5e6f" },
      authorization: { channel: "card" },
    },
  });
  assert.ok(paid);
  assert.equal(paid.amount, 2500);
  assert.equal(paid.currency, "NGN");
  assert.equal(paid.method, "card");
  assert.equal(paid.succeeded, true);
  assert.equal(ledgerStatus(paid), "verified");
  assert.equal(paid.orderId, "0b3b1f9e-6f4e-4a5a-9d6e-1c2b3a4d5e6f");

  // A reversed charge is recorded but must never reach the verified ledger, which is
  // what dashboard revenue sums.
  const reversed = normalizePaystackEvent({
    event: "charge.dispute.create",
    data: { id: 1, reference: "T1", amount: 100 },
  });
  assert.ok(reversed);
  assert.equal(reversed.succeeded, false);
  assert.equal(ledgerStatus(reversed), "failed");
});

test("Flutterwave decides success from the status field, not the event name", () => {
  const base = { event: "charge.completed", data: { id: 9, tx_ref: "tx-1", amount: 1500, currency: "NGN" } };
  const ok = normalizeFlutterwaveEvent({ ...base, data: { ...base.data, status: "successful" } });
  const bad = normalizeFlutterwaveEvent({ ...base, data: { ...base.data, status: "failed" } });
  assert.equal(ok?.succeeded, true);
  assert.equal(bad?.succeeded, false);
  // Amounts are major units for Flutterwave, unlike Paystack's kobo.
  assert.equal(ok?.amount, 1500);
});

test("a non-UUID metadata value is not treated as an order id", () => {
  const event = normalizePaystackEvent({
    event: "charge.success",
    data: { id: 1, reference: "T1", amount: 100, status: "success", metadata: { order_id: "not-an-order" } },
  });
  assert.equal(event?.orderId, null);
});

test("an unparseable payload yields null instead of a half-populated record", () => {
  assert.equal(normalizePaystackEvent(null), null);
  assert.equal(normalizePaystackEvent({}), null);
  assert.equal(normalizePaystackEvent({ event: "charge.success", data: {} }), null);
  assert.equal(normalizeFlutterwaveEvent({ event: "charge.completed", data: {} }), null);
});

test("a late webhook never walks fulfilment backwards", () => {
  assert.equal(orderStatusForPayment("awaiting_payment"), "confirmed");
  assert.equal(orderStatusForPayment("pending"), "confirmed");
  assert.equal(orderStatusForPayment("processing"), "confirmed");
  // A retry days later must not un-ship a shipped order.
  assert.equal(orderStatusForPayment("shipped"), "shipped");
  assert.equal(orderStatusForPayment("delivered"), "delivered");
  assert.equal(orderStatusForPayment("cancelled"), "cancelled");
});
