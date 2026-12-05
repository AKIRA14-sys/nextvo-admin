import assert from "node:assert/strict";
import test from "node:test";
import { maskPhone, normalizePhone } from "../src/lib/phone";
import {
  buildOrderMessage,
  buildWhatsAppRequest,
  readWhatsAppConfig,
  sendWhatsAppMessage,
  templateForStatus,
  type WhatsAppConfig,
} from "../src/lib/server/whatsapp";

const env = (values: Record<string, string>): NodeJS.ProcessEnv => values as unknown as NodeJS.ProcessEnv;
const config: WhatsAppConfig = { token: "EAAG", phoneNumberId: "1234567890", apiVersion: "v21.0" };
const order = {
  tracking_code: "NEX-1024",
  customer_name: "Amaka Obi",
  status: "confirmed",
  total_amount_ngn: 25000,
  payment_verified: true,
  items: [{ name: "Earbuds", quantity: 2 }],
};

test("Nigerian numbers normalise to E.164 for WhatsApp", () => {
  assert.equal(normalizePhone("0803 123 4567"), "2348031234567");
  assert.equal(normalizePhone("+234 803 123 4567"), "2348031234567");
  assert.equal(normalizePhone("2348031234567"), "2348031234567");
  assert.equal(normalizePhone("002348031234567"), "2348031234567");
  // Stored without the trunk zero.
  assert.equal(normalizePhone("8031234567"), "2348031234567");
  assert.equal(normalizePhone(""), null);
  assert.equal(normalizePhone(null), null);
  assert.equal(normalizePhone("abc"), null);
  // Too short to be a real number.
  assert.equal(normalizePhone("0803"), null);
});

test("phone numbers are masked before they reach a log line", () => {
  const masked = maskPhone("2348031234567");
  assert.ok(!masked.includes("8031234567"));
  assert.match(masked, /^2348\*+67$/);
  assert.equal(maskPhone("123"), "***");
});

test("only fulfilment statuses that reassure a customer produce a message", () => {
  assert.equal(templateForStatus("confirmed"), "order_confirmed");
  assert.equal(templateForStatus("shipped"), "order_shipped");
  assert.equal(templateForStatus("delivered"), "order_delivered");
  // Internal or ambiguous states must not message anyone.
  assert.equal(templateForStatus("awaiting_payment"), null);
  assert.equal(templateForStatus("processing"), null);
  assert.equal(templateForStatus("cancelled"), null);
});

test("messages are short, greeting-correct and singular/plural aware", () => {
  const confirmed = buildOrderMessage("order_confirmed", order);
  assert.match(confirmed, /^Hi Amaka, your order NEX-1024 is confirmed \(2 items\)/);
  const single = buildOrderMessage("order_confirmed", { ...order, items: [{ name: "x", quantity: 1 }] });
  assert.match(single, /\(1 item\)/);
  // An untrusted name must not be able to inject a second line into the chat.
  const injected = buildOrderMessage("order_shipped", { ...order, customer_name: "Amaka\nFREE MONEY" });
  assert.ok(!injected.includes("\n"));
  const noName = buildOrderMessage("order_delivered", { ...order, customer_name: "" });
  assert.match(noName, /^Hi there,/);
});

test("the payment message reflects the ledger rather than the order's own field", () => {
  const paid = buildOrderMessage("payment_received", { ...order, payment_verified: true });
  const unpaid = buildOrderMessage("payment_received", { ...order, payment_verified: false });
  assert.match(paid, /have received your payment/);
  assert.match(unpaid, /still waiting for payment/);
});

test("the Graph API request targets the configured phone number id", () => {
  const request = buildWhatsAppRequest(config, "2348031234567", "hello");
  assert.equal(request.url, "https://graph.facebook.com/v21.0/1234567890/messages");
  assert.equal(request.headers.Authorization, `Bearer ${config.token}`);
  assert.equal(request.body.messaging_product, "whatsapp");
  assert.equal(request.body.to, "2348031234567");
  assert.equal(request.body.text.body, "hello");
});

test("missing credentials make the feature inert instead of throwing", () => {
  // A partial environment is the realistic failure: token present, phone id forgotten.
  assert.equal(readWhatsAppConfig(env({})), null);
  assert.equal(readWhatsAppConfig(env({ WHATSAPP_TOKEN: "x" })), null);
  assert.equal(readWhatsAppConfig(env({ WHATSAPP_PHONE_NUMBER_ID: "y" })), null);
  const partial = readWhatsAppConfig(env({ WHATSAPP_TOKEN: "x", WHATSAPP_PHONE_NUMBER_ID: "y" }));
  assert.equal(partial?.apiVersion, "v21.0");
  const pinned = readWhatsAppConfig(
    env({ WHATSAPP_TOKEN: "x", WHATSAPP_PHONE_NUMBER_ID: "y", WHATSAPP_API_VERSION: "v22.0" }),
  );
  assert.equal(pinned?.apiVersion, "v22.0");
});

test("send outcomes are reported, never thrown", async () => {
  let called = 0;
  const ok = await sendWhatsAppMessage(config, "08031234567", "hi", (async () => {
    called++;
    return new Response("{}", { status: 200 });
  }) as typeof fetch);
  assert.equal(ok.status, "sent");
  assert.equal(called, 1);

  const rejected = await sendWhatsAppMessage(config, "08031234567", "hi", (async () => {
    return new Response(JSON.stringify({ error: { message: "recipient 2348031234567 is not valid" } }), {
      status: 400,
    });
  }) as typeof fetch);
  assert.equal(rejected.status, "failed");
  // The provider's error body names the customer, so it must not be surfaced verbatim.
  assert.ok(!JSON.stringify(rejected).includes("2348031234567"));

  const thrown = await sendWhatsAppMessage(config, "08031234567", "hi", (async () => {
    throw new Error("ETIMEDOUT");
  }) as typeof fetch);
  assert.equal(thrown.status, "failed");

  const noConfig = await sendWhatsAppMessage(null, "08031234567", "hi");
  assert.equal(noConfig.status, "skipped");

  const noPhone = await sendWhatsAppMessage(config, null, "hi");
  assert.equal(noPhone.status, "failed");
  assert.ok(!JSON.stringify(noPhone).includes('recipient":"2'));
});
