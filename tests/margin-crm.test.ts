import assert from "node:assert/strict";
import test from "node:test";
import {
  applyPercentChange,
  assessMargin,
  belowTargetCount,
  landedCostNgn,
  marginPercent,
  parseRates,
  sortByMargin,
  validateBulkPrice,
  validateBulkStock,
  type MarginAssessment,
} from "../src/lib/margin";
import { lagosDayKey, startOfDay } from "../src/lib/crm";
import {
  MAX_NOTE_LENGTH,
  describeFollowUp,
  followUpRank,
  followUpState,
  normalizeNote,
  nudgeBlocker,
  parseLocalDateTime,
  toLocalInputValue,
} from "../src/lib/crm";

test("a foreign supplier price without a rate is unknown, not free", () => {
  // Treating a missing rate as zero cost would report a healthy margin on a product
  // that may be losing money — the exact failure this feature exists to catch.
  assert.deepEqual(landedCostNgn(20, "USD", parseRates({})), { known: false, reason: "No USD rate entered" });
  assert.deepEqual(landedCostNgn(20, "USD", parseRates({ USD: "0" })), { known: false, reason: "No USD rate entered" });
  assert.deepEqual(landedCostNgn(null, "NGN", parseRates({})), { known: false, reason: "No supplier price recorded" });
  assert.deepEqual(landedCostNgn(0, "NGN", parseRates({})), { known: false, reason: "Supplier price is zero" });
  assert.deepEqual(landedCostNgn(20, "", parseRates({})), { known: false, reason: "Supplier currency not recorded" });
});

test("rates convert foreign costs and NGN is always 1", () => {
  const rates = parseRates({ usd: "1600", GBP: "2000", CNY: "220" });
  assert.deepEqual(landedCostNgn(20, "USD", rates), { known: true, costNgn: 32000 });
  assert.deepEqual(landedCostNgn(15000, "NGN", rates), { known: true, costNgn: 15000 });
  assert.deepEqual(landedCostNgn(100, "cny", rates), { known: true, costNgn: 22000 });
  // Nonsense entries are dropped rather than stored as a zero rate.
  const dirty = parseRates({ USD: "-5", GBP: "abc", "": "100", EUR: "" });
  assert.deepEqual(dirty, { NGN: 1 });
});

test("margin is a share of selling price and handles the loss case", () => {
  assert.equal(marginPercent(10000, 7000), 30);
  assert.equal(marginPercent(10000, 12000), -20);
  assert.equal(marginPercent(0, 100), null);
  assert.equal(marginPercent(10000, -1), null);
});

test("assessment flags below-target products and refuses to judge unknown ones", () => {
  const rates = parseRates({ USD: "1600" });
  const losing = assessMargin({ price_ngn: 20000, supplier_price: 20, supplier_currency: "USD" }, rates, 25);
  assert.equal(losing.unknown, false);
  assert.equal(losing.belowTarget, true);
  assert.equal(losing.margin, -60);

  const healthy = assessMargin({ price_ngn: 50000, supplier_price: 20, supplier_currency: "USD" }, rates, 25);
  assert.equal(healthy.belowTarget, false);
  assert.equal(healthy.margin, 36);

  const unknown = assessMargin({ price_ngn: 50000, supplier_price: 20, supplier_currency: "GBP" }, rates, 25);
  assert.equal(unknown.unknown, true);
  // Unknown must never be counted as healthy or as a problem.
  assert.equal(unknown.belowTarget, false);
  assert.equal(unknown.margin, null);
});

test("unknown rows sort last, never into the danger zone", () => {
  const make = (margin: number | null): { assessment: MarginAssessment; tag: string } => ({
    tag: `${margin}`,
    assessment: {
      cost: margin === null ? { known: false, reason: "x" } : { known: true, costNgn: 1 },
      margin,
      unknown: margin === null,
      belowTarget: margin !== null && margin < 25,
    },
  });
  const sorted = sortByMargin([make(null), make(40), make(-5), make(10)]);
  assert.deepEqual(
    sorted.map((r) => r.tag),
    ["-5", "10", "40", "null"],
  );
  assert.equal(belowTargetCount(sorted), 2);
});

test("bulk price changes round to a tidy step and never hit zero", () => {
  assert.equal(applyPercentChange(4537, 10, 50), 5000);
  assert.equal(applyPercentChange(4537, -50, 50), 2250);
  // A deep cut on a cheap item is smaller than the rounding step, so it keeps its real
  // value (₦6) rather than collapsing to the ₦1 floor.
  assert.equal(applyPercentChange(60, -90, 50), 6);
  assert.equal(applyPercentChange(1, -90, 50), 1);
  assert.equal(applyPercentChange(0, 10), 0);
});

test("bulk operations are validated before they reach the database", () => {
  assert.equal(validateBulkPrice(0), "Enter a non-zero percentage.");
  assert.equal(validateBulkPrice(95), "Change at most 90% at a time.");
  assert.equal(validateBulkPrice(Number.NaN), "Enter a percentage.");
  assert.equal(validateBulkPrice(-15), null);
  assert.equal(validateBulkStock(-1), "Stock cannot be negative.");
  assert.equal(validateBulkStock(1.5), "Enter a whole number.");
  assert.equal(validateBulkStock(12), null);
});

test("CRM notes are trimmed and bounded, and blank clears the column", () => {
  assert.equal(normalizeNote("  call back after 5  "), "call back after 5");
  assert.equal(normalizeNote("   "), null);
  assert.equal(normalizeNote(null), null);
  assert.equal(normalizeNote("x".repeat(900))?.length, MAX_NOTE_LENGTH);
});

test("a datetime-local value is read as local wall-clock time, not UTC", () => {
  const now = new Date(2026, 11, 5, 9, 0, 0);
  const parsed = parseLocalDateTime("2026-12-06T14:30", now);
  assert.ok(parsed);
  // Reading the string as UTC in Lagos would move a 14:30 reminder to 15:30.
  assert.equal(parsed.getHours(), 14);
  assert.equal(parsed.getMinutes(), 30);
  // A past time is a typo, not a reminder.
  assert.equal(parseLocalDateTime("2026-12-04T14:30", now), null);
  assert.equal(parseLocalDateTime("", now), null);
  assert.equal(parseLocalDateTime("nonsense", now), null);
  assert.equal(toLocalInputValue(parsed), "2026-12-06T14:30");
  assert.equal(toLocalInputValue(null), "");
});

test("follow-up state distinguishes overdue, today and upcoming", () => {
  // 14:00 UTC on 5 Dec is 15:00 in Lagos — the same day either way.
  const now = new Date("2026-12-05T14:00:00Z");
  assert.equal(followUpState(null, now), "none");
  // Earlier today is still "today", not overdue.
  assert.equal(followUpState(new Date("2026-12-05T08:00:00Z"), now), "today");
  // 22:00 UTC on the 4th is 23:00 in Lagos — late on the 4th, so genuinely overdue.
  assert.equal(followUpState(new Date("2026-12-04T22:00:00Z"), now), "overdue");
  assert.equal(followUpState(new Date("2026-12-08T09:00:00Z"), now), "upcoming");
  assert.equal(followUpState("not a date", now), "none");
  assert.ok(followUpRank("overdue") < followUpRank("today"));
  assert.ok(followUpRank("today") < followUpRank("upcoming"));
  assert.ok(followUpRank("upcoming") < followUpRank("none"));
  assert.match(describeFollowUp("overdue", new Date("2026-12-04T00:00:00Z")), /Follow up overdue/);
  assert.equal(describeFollowUp("none", null), "");
});

test("follow-up windows use the Lagos day, not the browser's", () => {
  // 22:30 UTC on 4 Dec is 23:30 in Lagos — still the 4th.
  const lateOnThe4th = new Date("2026-12-04T22:30:00Z");
  // 23:30 UTC on 4 Dec is 00:30 in Lagos — already the 5th there.
  const justAfterLagosMidnight = new Date("2026-12-04T23:30:00Z");

  assert.equal(lagosDayKey(lateOnThe4th), "2026-12-04");
  assert.equal(lagosDayKey(justAfterLagosMidnight), "2026-12-05", "Lagos has already rolled over");

  // A follow-up at 23:45 Lagos time on the 4th (22:45 UTC) is overdue the moment Lagos
  // passes midnight, even though a UTC clock still reads 4 Dec.
  assert.equal(followUpState(new Date("2026-12-04T22:45:00Z"), justAfterLagosMidnight), "overdue");

  // startOfDay returns Lagos midnight as an instant.
  assert.equal(startOfDay(new Date("2026-12-05T09:00:00Z")).toISOString(), "2026-12-04T23:00:00.000Z");

  // The label renders in store time regardless of the machine's timezone.
  assert.match(describeFollowUp("upcoming", new Date("2026-12-08T09:00:00Z")), /Follow up 8 Dec/);
});

test("nudges are blocked with a reason before the request is sent", () => {
  assert.match(nudgeBlocker("08031234567", false) ?? "", /not configured/);
  assert.match(nudgeBlocker("", true) ?? "", /no customer phone/);
  assert.equal(nudgeBlocker("08031234567", true), null);
});
