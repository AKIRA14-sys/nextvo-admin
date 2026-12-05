import assert from "node:assert/strict";
import test from "node:test";
import {
  balanceLink,
  balanceLinkMessage,
  dispatchBlocker,
  isValidDeliveryPin,
  moneyBreakdown,
  packingAlerts,
  paymentBadge,
  paymentPlanLabel,
  preDispatchVideoMessage,
  riderSlipLink,
  safeBalanceToken,
  storefrontOrigin,
} from "../src/lib/orders-dispatch";

test("a POD commitment payment is highlighted as collect-on-delivery", () => {
  const badge = paymentBadge("commitment_paid");
  assert.equal(badge.label, "POD Commitment Paid — Collect Balance on Delivery");
  assert.equal(badge.collectOnDelivery, true);
  assert.equal(badge.tone, "amber");
  assert.equal(paymentBadge("paid").collectOnDelivery, false);
  // An unexpected status must never look like a paid order.
  assert.equal(paymentBadge("something_new").tone, "neutral");
  assert.equal(paymentBadge(null).collectOnDelivery, false);
  assert.equal(paymentPlanLabel("pay_on_delivery"), "Pay on Delivery");
  assert.equal(paymentPlanLabel("pay_now"), "Pay Now");
  assert.equal(paymentPlanLabel(undefined), "Pay Now");
});

test("money comes from the stored columns so the admin cannot disagree with the rider", () => {
  const breakdown = moneyBreakdown({
    subtotal_amount_ngn: 20000,
    shipping_fee_ngn: 1500,
    total_amount_ngn: 21500,
    commitment_fee_ngn: 1500,
    amount_paid_ngn: 1500,
    balance_due_ngn: 20000,
  });
  assert.deepEqual(breakdown, {
    subtotal: 20000,
    shipping: 1500,
    total: 21500,
    commitment: 1500,
    paid: 1500,
    balanceDue: 20000,
  });
  // Nulls and non-numbers must render as zero, never NaN or a missing field.
  assert.equal(moneyBreakdown({}).balanceDue, 0);
  assert.equal(moneyBreakdown({ balance_due_ngn: Number.NaN }).balanceDue, 0);
});

test("balance links point at the storefront and survive a trailing slash", () => {
  const token = "pod_0123456789abcdef0123456789abcdef";
  assert.equal(
    balanceLink("https://nextvo-shop.vercel.app", token),
    `https://nextvo-shop.vercel.app/pay-balance/${token}`,
  );
  assert.equal(
    balanceLink("https://nextvo-shop.vercel.app/", token),
    balanceLink("https://nextvo-shop.vercel.app", token),
  );
  assert.equal(
    riderSlipLink("https://nextvo-shop.vercel.app", token),
    `https://nextvo-shop.vercel.app/pay-balance/${token}?rider=1`,
  );
  // A missing env var must still produce a working link on the live shop.
  assert.equal(storefrontOrigin(""), "https://nextvo-shop.vercel.app");
  assert.equal(storefrontOrigin(null), "https://nextvo-shop.vercel.app");
  assert.equal(storefrontOrigin("  "), "https://nextvo-shop.vercel.app");
});

test("only a well-formed balance token is treated as usable", () => {
  assert.equal(safeBalanceToken("pod_0123456789abcdef0123456789abcdef"), "pod_0123456789abcdef0123456789abcdef");
  // A malformed token would produce a dead QR code that a rider scans at the door.
  assert.equal(safeBalanceToken("pod_short"), null);
  assert.equal(safeBalanceToken("  pod_0123456789abcdef0123456789abcdef  "), "pod_0123456789abcdef0123456789abcdef");
  assert.equal(safeBalanceToken(null), null);
  // Anything that is not a token must not be smuggled into a URL.
  assert.equal(safeBalanceToken("../admin"), null);
  assert.equal(safeBalanceToken("pod_0123456789ABCDEF0123456789ABCDEF"), null);
});

test("the pre-dispatch video message matches what the buyer expects on WhatsApp", () => {
  const message = preDispatchVideoMessage("Amaka Obi", "NXV-ABC123");
  assert.equal(message, "Hello Amaka, here is the live test & packing video for your NEXTVO order NXV-ABC123!");
  // A newline in a customer name must not break the message into a second line.
  assert.ok(!preDispatchVideoMessage("Amaka\nFREE", "NXV-1").includes("\n"));
  assert.match(preDispatchVideoMessage("", "NXV-1"), /^Hello there,/);
});

test("the balance message states the amount in Naira", () => {
  const message = balanceLinkMessage("Amaka Obi", "NXV-1", "https://shop/pay-balance/pod_x", 20000);
  assert.match(message, /₦20000\.00/);
  assert.match(message, /https:\/\/shop\/pay-balance\/pod_x/);
  assert.match(message, /balance due/i);
});

test("packing alerts catch the mistakes that cost money", () => {
  const alerts = packingAlerts({
    promo_gift_label: "Free Type-C Cable Gift",
    promo_free_delivery_applied: true,
    payment_plan: "pay_on_delivery",
    balance_due_ngn: 20000,
  });
  assert.equal(alerts.length, 3);
  assert.match(alerts[0].text, /🎁 PACK BONUS GIFT: Free Type-C Cable Gift/);
  assert.equal(alerts[0].kind, "gift");
  assert.equal(alerts[1].kind, "free-delivery");
  assert.match(alerts[2].text, /COLLECT ₦20000\.00 BALANCE ON DELIVERY/);

  // A paid-in-full order has nothing to collect and no gift to add.
  assert.deepEqual(packingAlerts({ payment_status: "paid", payment_plan: "pay_now", balance_due_ngn: 0 }), []);
  // An empty gift label means the promo did not award one; do not prompt for it.
  assert.deepEqual(packingAlerts({ promo_gift_label: "  " }), []);
});

test("a PIN is four digits and leading zeros are significant", () => {
  assert.equal(isValidDeliveryPin("0123"), true);
  assert.equal(isValidDeliveryPin(" 4821 "), true);
  assert.equal(isValidDeliveryPin("123"), false);
  assert.equal(isValidDeliveryPin("12345"), false);
  assert.equal(isValidDeliveryPin("12a4"), false);
  assert.equal(isValidDeliveryPin(""), false);
});

test("shipping is blocked without a rider, matching the SQL guard", () => {
  assert.match(dispatchBlocker("", "shipped") ?? "", /Assign a rider/);
  assert.match(dispatchBlocker("   ", "shipped") ?? "", /Assign a rider/);
  assert.equal(dispatchBlocker("Musa", "shipped"), null);
  // Other statuses do not require a rider.
  assert.equal(dispatchBlocker("", "processing"), null);
  assert.equal(dispatchBlocker(null, "delivered"), null);
});
