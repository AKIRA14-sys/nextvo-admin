import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEFAULT_NOT_ORDERED_DAYS, normalizeNotOrderedDays, notOrderedDaysFromRows } from "../src/lib/preorder";
import {
  buildPreorderAdminAlert,
  buildPreorderCustomerMessage,
  PREORDER_NOTIFICATION_KINDS,
} from "../src/lib/server/preorder-notifications";

/**
 * Pre-order notifications — the text, the refusals and the wiring (Part 4).
 *
 * Two halves: the pure builders (a fact missing removes the sentence; nothing is ever
 * filled with a placeholder), and the source contracts of the two crons, the send
 * helper and the Zenitsu tools (cron secret, gate before provider, sends only when a
 * number exists, read-only tools). Nothing here calls a provider — that is what the
 * database tests and the honest outcome types are for.
 */

const read = (path: string) => readFileSync(path, "utf8");

const transitCron = read("src/app/api/cron/preorder-transit/route.ts");
const adminCron = read("src/app/api/cron/preorder-admin/route.ts");
const notifyHelper = read("src/lib/server/preorder-notify.ts");
const toolsModule = read("src/lib/server/zenitsu/preorder-tools.ts");
const vercel = read("vercel.json");

const facts = {
  trackingCode: "NVPRE0001",
  customerName: "Ada Obi",
  productName: "Overseas Headphones",
  quantity: 2,
  deliveryMinDays: 14,
  deliveryMaxDays: 25,
  estimatedDeliveryDate: "2026-12-24",
  statusLabel: "In transit from China",
  supplierTrackingNumber: "SF99887766",
  supplierTrackingUrl: "https://track.example.com/sf/99887766",
  speedafTrackingNumber: null,
  speedafTrackingUrl: null,
};

// -------------------------------------------------------------------------------------
// The four customer templates
// -------------------------------------------------------------------------------------

test("the payment confirmation thanks the customer and states the captured window", () => {
  const message = buildPreorderCustomerMessage("payment_confirmed", facts);
  assert.ok(message, "with a full window the message exists");
  assert.match(message!, /Thank you for your Pre-Order on NEXTVO!/);
  assert.match(message!, /NVPRE0001/);
  assert.match(message!, /Estimated delivery: 14-25 days\./, "the brief's window sentence, from the captured min/max");
  assert.match(message!, /Ada/, "the customer is greeted by first name");
});

test("the payment confirmation refuses to be built without a delivery window", () => {
  assert.equal(
    buildPreorderCustomerMessage("payment_confirmed", { ...facts, deliveryMinDays: null, deliveryMaxDays: null }),
    null,
  );
  assert.equal(
    buildPreorderCustomerMessage("payment_confirmed", { ...facts, trackingCode: " " }),
    null,
    "no order code, no message",
  );
});

test("the tracking message carries a real number, a real link and a real date — or nothing", () => {
  const message = buildPreorderCustomerMessage("tracking_available", facts);
  assert.ok(message);
  assert.match(message!, /Good news!/);
  assert.match(message!, /Tracking Number: SF99887766\./, "the brief's Tracking Number line");
  assert.match(
    message!,
    /Track here: https:\/\/track\.example\.com\/sf\/99887766/,
    "the brief's Track here line, from the stored URL",
  );
  assert.match(message!, /Estimated delivery: 2026-12-24\./, "the brief's date line, from the stored date");

  // No number: no message at all. An empty "Tracking Number:" would be a fabrication.
  assert.equal(buildPreorderCustomerMessage("tracking_available", { ...facts, supplierTrackingNumber: null }), null);
  assert.equal(
    buildPreorderCustomerMessage("tracking_available", {
      ...facts,
      supplierTrackingNumber: null,
      speedafTrackingNumber: null,
    }),
    null,
  );

  // A number without a link: still useful, and honest about the missing link.
  const withoutUrl = buildPreorderCustomerMessage("tracking_available", { ...facts, supplierTrackingUrl: null });
  assert.ok(withoutUrl);
  assert.ok(!withoutUrl!.includes("Track here"), "no URL means no Track here line — never a placeholder link");

  // A number without a date still states the captured window — that window is a real
  // stored promise, not an invention.
  const windowOnly = buildPreorderCustomerMessage("tracking_available", { ...facts, estimatedDeliveryDate: null });
  assert.ok(windowOnly);
  assert.match(windowOnly!, /Estimated delivery: 14-25 days\./);

  // With neither a date nor a window there is no delivery claim at all.
  const noDelivery = buildPreorderCustomerMessage("tracking_available", {
    ...facts,
    estimatedDeliveryDate: null,
    deliveryMinDays: null,
    deliveryMaxDays: null,
  });
  assert.ok(noDelivery);
  assert.ok(!noDelivery!.includes("Estimated delivery"), "no stored date and no window means no delivery claim");
});

test("the five-day update states the current status from the database's own label", () => {
  const message = buildPreorderCustomerMessage("transit_update", facts);
  assert.ok(message);
  assert.match(message!, /^Update on your Pre-Order NVPRE0001:/);
  assert.match(message!, /Current status: In transit from China\./);
  assert.equal(
    buildPreorderCustomerMessage("transit_update", { ...facts, statusLabel: null }),
    null,
    "no label, no message",
  );
});

test("the arrival message says Speedaf and only cites tracking that exists", () => {
  const message = buildPreorderCustomerMessage("arrived_nigeria", facts);
  assert.ok(message);
  assert.match(message!, /arrived in Nigeria and is now with Speedaf for final delivery/);

  const withoutSpeedaf = buildPreorderCustomerMessage("arrived_nigeria", { ...facts, speedafTrackingNumber: null });
  assert.ok(withoutSpeedaf);
  assert.ok(!withoutSpeedaf!.includes("Speedaf tracking:"), "no Speedaf number means no Speedaf number is claimed");
});

test("no template ever emits a placeholder, an undefined or an empty field", () => {
  const sparse = { trackingCode: "NVPRE0009" };
  for (const template of ["payment_confirmed", "tracking_available", "transit_update", "arrived_nigeria"] as const) {
    const message = buildPreorderCustomerMessage(template, sparse);
    if (message === null) continue;
    for (const forbidden of ["[TRACKING]", "[LINK]", "[DATE]", "[STATUS]", "undefined", "null", "NaN"]) {
      assert.ok(!message.includes(forbidden), `${template} must not contain ${forbidden}: ${message}`);
    }
  }
});

// -------------------------------------------------------------------------------------
// Admin alerts
// -------------------------------------------------------------------------------------

test("the threshold alert demands human confirmation before any conversion", () => {
  const alert = buildPreorderAdminAlert("threshold_reached", {
    productName: "Headphones",
    confirmedCount: 5,
    threshold: 5,
  });
  assert.ok(alert);
  assert.match(alert!, /5 paid pre-orders \(threshold 5\)/);
  assert.match(alert!, /Confirm physical arrival and enter the actual quantity/);
  assert.match(alert!, /will not do that for you/, "conversion is never offered as automatic");
  assert.equal(
    buildPreorderAdminAlert("threshold_reached", { productName: "Headphones", confirmedCount: null, threshold: null }),
    null,
  );
});

test("the daily digest is null when there is nothing to report, and stable while nothing changes", () => {
  assert.equal(buildPreorderAdminAlert("daily_digest", {}), null, "an empty watch list sends nothing");
  assert.equal(
    buildPreorderAdminAlert("daily_digest", { atThreshold: [], overdue: [], delayed: [] }),
    null,
    "empty arrays are nothing to report, not a report of zero",
  );

  const watch = {
    atThreshold: [{ name: "Headphones", confirmed: 5 }],
    overdue: [{ trackingCode: "NVPRE0001", productName: "Headphones" }],
    delayed: [{ trackingCode: "NVPRE0002", productName: "Speakers", statusLabel: "delayed" }],
  };
  const first = buildPreorderAdminAlert("daily_digest", watch);
  const second = buildPreorderAdminAlert("daily_digest", watch);
  assert.ok(first);
  assert.equal(first, second, "identical facts produce identical text, so the dedup key does not change day to day");
  assert.ok(
    !first!.includes("(1d)") && !first!.includes("days"),
    "no per-item ages that would change the wording daily",
  );
});

test("every admin alert refuses to be built from missing facts", () => {
  assert.equal(buildPreorderAdminAlert("preorder_confirmed", {}), null);
  assert.equal(buildPreorderAdminAlert("tracking_added", { trackingCode: "NVPRE0001" }), null, "no number, no alert");
  assert.equal(buildPreorderAdminAlert("arrived_nigeria", {}), null);
  assert.equal(buildPreorderAdminAlert("delayed", { trackingCode: "NVPRE0001" }), null, "no status, no alert");
  assert.equal(
    buildPreorderAdminAlert("notification_failed", { trackingCode: "NVPRE0001" }),
    null,
    "no reason, no alert",
  );
});

// -------------------------------------------------------------------------------------
// The not-ordered window
// -------------------------------------------------------------------------------------

test("the not-ordered window clamps like the threshold and defaults when unreadable", () => {
  assert.equal(normalizeNotOrderedDays(5), 5);
  assert.equal(normalizeNotOrderedDays("7"), 7, "a stored string still counts");
  assert.equal(normalizeNotOrderedDays(0), 1, "never below a day — zero would fire on every order");
  assert.equal(normalizeNotOrderedDays(9999), 90, "never so large the check is effectively off");
  assert.equal(normalizeNotOrderedDays("nonsense"), DEFAULT_NOT_ORDERED_DAYS);
  assert.equal(notOrderedDaysFromRows(null), DEFAULT_NOT_ORDERED_DAYS, "no settings rows means the default, not zero");
  assert.equal(notOrderedDaysFromRows([{ key: "other", value: {} }]), DEFAULT_NOT_ORDERED_DAYS);
  assert.equal(
    notOrderedDaysFromRows([{ key: "preorder", value: { sales_threshold: 5, not_ordered_days: 6 } }]),
    6,
    "read from the same key as the threshold",
  );
});

test("the notification kinds are exactly the six the rules seed", () => {
  assert.deepEqual([...PREORDER_NOTIFICATION_KINDS].sort(), [
    "preorder_admin_alert",
    "preorder_admin_digest",
    "preorder_arrived_update",
    "preorder_payment_confirmed",
    "preorder_tracking_update",
    "preorder_transit_update",
  ]);
});

// -------------------------------------------------------------------------------------
// Cron and helper source contracts
// -------------------------------------------------------------------------------------

test("both crons refuse to run without the cron secret and never open an unauthenticated door", () => {
  for (const [name, source] of [
    ["preorder-transit", transitCron],
    ["preorder-admin", adminCron],
  ] as const) {
    assert.ok(
      source.includes("CRON_SECRET is not configured; refusing to run unauthenticated."),
      `${name} fails closed`,
    );
    assert.ok(source.includes("Bearer ${cronSecret}"), `${name} checks the Vercel bearer`);
    assert.ok(source.includes("Unauthorized."), `${name} rejects a wrong secret`);
  }
});

test("the five-day cron only ever looks at moving statuses and stamps only real sends", () => {
  assert.ok(
    transitCron.includes(
      'const MOVING_STATUSES = ["in_transit_from_china", "arrived_in_nigeria", "with_speedaf", "out_for_delivery"]',
    ),
  );
  for (const terminal of ["delivered", "cancelled", "refunded"]) {
    assert.ok(!transitCron.includes(`"${terminal}"`), `${terminal} must not be eligible — the process stops there`);
  }
  assert.ok(transitCron.includes("UPDATE_INTERVAL_DAYS = 5"));
  assert.ok(transitCron.includes("last_transit_update_sent_at.lte."), "the five-day gap is read from the row itself");
  assert.ok(
    transitCron.includes('if (result.status === "sent")'),
    "the stamp moves only when the provider accepted — a held or failed attempt retries next run",
  );
  assert.ok(transitCron.includes('result.status === "suppressed"'), "a gate refusal is counted, not hidden");
  assert.ok(
    !transitCron.includes("process.env.PREORDER") && !transitCron.includes("LOW_STOCK"),
    "the customer cron reads no operator number",
  );
});

test("the daily digest sends nothing when there is nothing, and only to the operator's number", () => {
  assert.ok(adminCron.includes('delivery: "nothing-to-send"'), "an empty watch list is silence, not a message");
  assert.ok(adminCron.includes("process.env.PREORDER_ALERT_PHONE || process.env.LOW_STOCK_ALERT_PHONE"));
  assert.ok(adminCron.includes('kind: "preorder_admin_digest"'), "the digest uses its own gated kind");
  // The digest never touches a customer number: its only phone read is the operator's.
  const envReads = Array.from(new Set([...adminCron.matchAll(/process\.env\.([A-Z_]+)/g)].map((match) => match[1])));
  assert.deepEqual(envReads.sort(), ["CRON_SECRET", "LOW_STOCK_ALERT_PHONE", "PREORDER_ALERT_PHONE"]);
});

test("the send helper asks the gate first and reports the provider's answer, never its own hope", () => {
  assert.ok(
    notifyHelper.indexOf("await checkNotificationGate") < notifyHelper.indexOf("await sendWhatsAppMessage"),
    "gate before provider, in execution order",
  );
  assert.ok(
    notifyHelper.includes('status: "sent", reason: "Accepted by WhatsApp."'),
    "sent means the provider accepted the request",
  );
  assert.ok(
    notifyHelper.includes("WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS"),
    "unconfigured is skipped, with the existing reason",
  );
  assert.ok(notifyHelper.includes('status: "skipped"'), "a missing fact reports skipped");
  assert.ok(
    notifyHelper.includes("A required fact was missing, so no message was built. Nothing was sent."),
    "no message means nothing attempted",
  );
  assert.ok(notifyHelper.includes("recordNotificationOutcome"), "the outcome is recorded after the attempt");
  assert.ok(!notifyHelper.includes('status: "delivered"'), "nothing here can claim delivery — only acceptance");
});

test("the Zenitsu pre-order tools are reads: no insert, update, delete or rpc anywhere", () => {
  assert.ok(!toolsModule.includes(".insert("), "no writes");
  assert.ok(!toolsModule.includes(".update("), "no writes");
  assert.ok(!toolsModule.includes(".delete("), "no writes");
  assert.ok(!toolsModule.includes(".rpc("), "no RPCs — plain selects only");
  assert.ok(!toolsModule.includes("process.env"), "no configuration read");
  assert.ok(
    toolsModule.includes("data_available: false"),
    "a failed read reports unavailable rather than an empty answer",
  );
  assert.ok(
    toolsModule.includes("could not be read") || toolsModule.includes("Could not read"),
    "failures name the query that failed",
  );
});

test("the crons are registered in vercel.json on the schedules the brief asks for", () => {
  const parsed = JSON.parse(vercel) as { crons: { path: string; schedule: string }[] };
  const transit = parsed.crons.find((entry) => entry.path === "/api/cron/preorder-transit");
  const admin = parsed.crons.find((entry) => entry.path === "/api/cron/preorder-admin");
  assert.ok(transit, "the five-day transit cron is registered");
  assert.equal(transit!.schedule, "0 6 */5 * *", "every fifth day, not browser-dependent");
  assert.ok(admin, "the daily admin watch is registered");
  assert.equal(admin!.schedule, "0 8 * * *");
});
