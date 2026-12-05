/**
 * Margin maths shared by the margin watch view and its tests.
 *
 * The profit calculator is a manual what-if tool. This module answers the other
 * question: on the products already in the catalogue, which ones are currently losing
 * money? It also has to be honest about the one thing it cannot know — a supplier price
 * in a foreign currency needs an exchange rate, and no live rates are fetched. A missing
 * rate is therefore "unknown", never silently treated as zero cost (which would report a
 * healthy margin on a product that might be losing money) or as an error.
 */

export type MarginProduct = {
  product_id: string;
  name: string;
  price_ngn: number;
  supplier_price: number | null;
  supplier_currency: string | null;
  landed_cost_ngn: number | null;
  margin_percent: number | null;
  last_change: string | null;
};

/** Currencies the catalogue quotes supplier prices in. NGN needs no conversion. */
export const SUPPLIER_CURRENCIES = ["NGN", "USD", "GBP", "EUR", "CNY"] as const;

export const DEFAULT_RATES: Readonly<Record<string, number>> = { NGN: 1 };

export type RateTable = Readonly<Record<string, number>>;

/**
 * Reads a user-entered rate table, ignoring blanks and nonsense. A zero or negative rate
 * is dropped rather than stored, because it would make every foreign cost read as free.
 */
export function parseRates(input: Readonly<Record<string, string>>): RateTable {
  const rates: Record<string, number> = { NGN: 1 };
  for (const [currency, raw] of Object.entries(input)) {
    const code = currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || code === "NGN") continue;
    const value = Number(String(raw).trim());
    if (!Number.isFinite(value) || value <= 0) continue;
    rates[code] = value;
  }
  return rates;
}

export type LandedCost = { known: true; costNgn: number } | { known: false; reason: string };

/**
 * Converts a supplier price to naira. Returns an explicit unknown state when the
 * currency is foreign and no rate was supplied.
 */
export function landedCostNgn(
  supplierPrice: number | null,
  supplierCurrency: string | null,
  rates: RateTable,
): LandedCost {
  if (supplierPrice === null || !Number.isFinite(supplierPrice)) {
    return { known: false, reason: "No supplier price recorded" };
  }
  if (supplierPrice <= 0) return { known: false, reason: "Supplier price is zero" };
  const code = (supplierCurrency || "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return { known: false, reason: "Supplier currency not recorded" };
  const rate = rates[code];
  if (code !== "NGN" && (!rate || !Number.isFinite(rate) || rate <= 0)) {
    return { known: false, reason: `No ${code} rate entered` };
  }
  return { known: true, costNgn: supplierPrice * (code === "NGN" ? 1 : rate) };
}

/** Gross margin as a percentage of selling price, matching the profit calculator. */
export function marginPercent(sellingPrice: number, costNgn: number): number | null {
  if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) return null;
  if (!Number.isFinite(costNgn) || costNgn < 0) return null;
  return ((sellingPrice - costNgn) / sellingPrice) * 100;
}

export type MarginAssessment = {
  cost: LandedCost;
  margin: number | null;
  /** Margin could not be computed, so this product must not be labelled healthy. */
  unknown: boolean;
  belowTarget: boolean;
};

export function assessMargin(
  product: Pick<MarginProduct, "price_ngn" | "supplier_price" | "supplier_currency">,
  rates: RateTable,
  targetPercent: number,
): MarginAssessment {
  const cost = landedCostNgn(product.supplier_price, product.supplier_currency, rates);
  if (!cost.known) return { cost, margin: null, unknown: true, belowTarget: false };
  const margin = marginPercent(product.price_ngn, cost.costNgn);
  if (margin === null) return { cost, margin: null, unknown: true, belowTarget: false };
  return { cost, margin, unknown: false, belowTarget: margin < targetPercent };
}

/** Sorts the worst margin first; unknown rows sink to the bottom, never to the top. */
export function sortByMargin<T extends { assessment: MarginAssessment }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    if (a.assessment.unknown !== b.assessment.unknown) return a.assessment.unknown ? 1 : -1;
    return (a.assessment.margin ?? 0) - (b.assessment.margin ?? 0);
  });
}

/** Products in the danger zone: below target, worst first. */
export function belowTargetCount(rows: readonly { assessment: MarginAssessment }[]): number {
  return rows.filter((row) => row.assessment.belowTarget).length;
}

/**
 * Percentage price change for the bulk tool, rounded to the nearest step so a sweep
 * produces tidy prices (₦4,537 → ₦4,550) rather than ₦4,536.99.
 */
export function applyPercentChange(price: number, percent: number, roundTo = 50): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  const raw = price * (1 + percent / 100);
  const step = roundTo > 0 ? roundTo : 1;
  const rounded = Math.round(raw / step) * step;
  // A cheap item (₦60) is smaller than the rounding step, so rounding it toward the
  // nearest ₦50 would collapse it to ₦1. Keep the real value instead.
  if (rounded === 0) return Math.max(1, Math.round(raw));
  return Math.max(1, rounded);
}

/** Validates a bulk operation before it reaches the database. */
export function validateBulkPrice(percent: number): string | null {
  if (!Number.isFinite(percent)) return "Enter a percentage.";
  if (percent === 0) return "Enter a non-zero percentage.";
  if (Math.abs(percent) > 90) return "Change at most 90% at a time.";
  return null;
}

export function validateBulkStock(quantity: number): string | null {
  if (!Number.isInteger(quantity)) return "Enter a whole number.";
  if (quantity < 0) return "Stock cannot be negative.";
  if (quantity > 1_000_000) return "That stock level looks wrong.";
  return null;
}
