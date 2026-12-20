/**
 * Pre-order rules that are not allowed to differ between screens.
 *
 * The threshold, the profit calculation and the conversion guards live here rather than
 * in a page component, because three surfaces read them — the product management list,
 * the order dashboard and Zenitsu — and a threshold that means5 in one place and 8 in
 * another is worse than no threshold at all.
 *
 * Nothing here talks to the database or the network. Every function is total: it returns
 * a value for any input rather than throwing, so an unavailable setting degrades to the
 * documented default instead of taking a screen down with it.
 */

/** The brief's example default: five successful paid pre-orders. */
export const DEFAULT_PREORDER_THRESHOLD = 5;
export const MIN_PREORDER_THRESHOLD = 1;
export const MAX_PREORDER_THRESHOLD = 1000;

/** The message the brief specifies as the default pre-order copy. */
export const DEFAULT_PREORDER_MESSAGE = "This product ships from overseas. Please allow 14-25 days for delivery.";

export const PREORDER_MIN_DAYS_DEFAULT = 14;
export const PREORDER_MAX_DAYS_DEFAULT = 25;

/** Hard ceiling on the message so a product page cannot be turned into an essay. */
export const PREORDER_MESSAGE_MAX_LENGTH = 1000;

export type SettingRow = { key: string; value: unknown };

/** Clamps any stored or supplied threshold to a safe integer. */
export function normalizePreorderThreshold(value: unknown): number {
  const numeric = typeof value === "string" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric)) return DEFAULT_PREORDER_THRESHOLD;
  const rounded = Math.round(numeric);
  if (rounded < MIN_PREORDER_THRESHOLD) return MIN_PREORDER_THRESHOLD;
  if (rounded > MAX_PREORDER_THRESHOLD) return MAX_PREORDER_THRESHOLD;
  return rounded;
}

/** Reads the threshold out of `nextvo_store_settings` rows (key = 'preorder'). */
export function preorderThresholdFromRows(rows: readonly SettingRow[] | null | undefined): number {
  for (const row of rows || []) {
    if (row?.key !== "preorder") continue;
    const value = row.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    return normalizePreorderThreshold((value as Record<string, unknown>).sales_threshold);
  }
  return DEFAULT_PREORDER_THRESHOLD;
}

/**
 * How long a confirmed pre-order may sit in `waiting_to_order` before the daily admin
 * digest mentions it. Same reading rules as the threshold: one settings key, a default
 * when the key is absent, and a clamp so a typo cannot silence the check forever.
 */
export const DEFAULT_NOT_ORDERED_DAYS = 3;
export const MIN_NOT_ORDERED_DAYS = 1;
export const MAX_NOT_ORDERED_DAYS = 90;

export function normalizeNotOrderedDays(value: unknown): number {
  const numeric = typeof value === "string" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric)) return DEFAULT_NOT_ORDERED_DAYS;
  const rounded = Math.round(numeric);
  if (rounded < MIN_NOT_ORDERED_DAYS) return MIN_NOT_ORDERED_DAYS;
  if (rounded > MAX_NOT_ORDERED_DAYS) return MAX_NOT_ORDERED_DAYS;
  return rounded;
}

export function notOrderedDaysFromRows(rows: readonly SettingRow[] | null | undefined): number {
  for (const row of rows || []) {
    if (row?.key !== "preorder") continue;
    const value = row.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    return normalizeNotOrderedDays((value as Record<string, unknown>).not_ordered_days);
  }
  return DEFAULT_NOT_ORDERED_DAYS;
}

/**
 * Where a product sits relative to the threshold.
 *
 * "Approaching" is deliberately two orders wide (and never fewer than one), so the list
 * flags a product that is actually close rather than one with a single sale. A product
 * at exactly the threshold is `reached`, not approaching — the conversion action belongs
 * to the reached state.
 */
export type ThresholdState = "reached" | "approaching" | "none";

export function thresholdState(confirmedPaidPreorders: number, threshold: number): ThresholdState {
  const count = Number.isFinite(confirmedPaidPreorders) ? Math.max(0, Math.trunc(confirmedPaidPreorders)) : 0;
  const limit = normalizePreorderThreshold(threshold);
  if (count >= limit) return "reached";
  const approachFrom = Math.max(1, limit - 2);
  return count >= approachFrom ? "approaching" : "none";
}

/**
 * Total supplier cost = product cost + shipping.
 *
 * Two different kinds of "null" are kept apart on purpose. An ABSENT input (nothing
 * typed yet) contributes nothing, so one known figure is still a total. An INVALID input
 * — a negative number, something that is not a number at all — makes the whole total
 * unknown, because quietly treating -5 as 0 would report a cost the form never stated.
 * Both cases with no usable input return null: never 0, which would read as "free".
 */
export function totalSupplierCost(supplierCost: unknown, supplierShippingCost: unknown): number | null {
  const cost = moneyOrNull(supplierCost);
  const shipping = moneyOrNull(supplierShippingCost);
  const costAbsent = isAbsent(supplierCost);
  const shippingAbsent = isAbsent(supplierShippingCost);
  if (!costAbsent && cost === null) return null;
  if (!shippingAbsent && shipping === null) return null;
  if (costAbsent && shippingAbsent) return null;
  return roundMoney((cost ?? 0) + (shipping ?? 0));
}

function isAbsent(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === "string" && value.trim() === "";
}

/**
 * Estimated gross profit = selling price − total supplier cost.
 *
 * Returns null when either side is unknown rather than treating a missing cost as zero,
 * which would report the entire selling price as profit. The caller must label this as
 * ESTIMATED: it excludes fees, packaging, local delivery and every other expense.
 */
export function estimatedGrossProfit(sellingPrice: unknown, totalCost: number | null): number | null {
  const price = moneyOrNull(sellingPrice);
  if (price === null || totalCost === null) return null;
  return roundMoney(price - totalCost);
}

function moneyOrNull(value: unknown): number | null {
  const numeric = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) return null;
  return roundMoney(numeric);
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The settings payload written by the threshold action. */
export function buildPreorderSettings(threshold: number, previous: unknown): Record<string, unknown> {
  const base =
    previous && typeof previous === "object" && !Array.isArray(previous)
      ? ({ ...(previous as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  base.sales_threshold = normalizePreorderThreshold(threshold);
  return base;
}

export type ConversionInput = {
  confirmPhysicalArrival: unknown;
  stockQuantity: unknown;
};

export type ConversionResult = { ok: true; stockQuantity: number } | { ok: false; error: string };

/**
 * Guards the pre-order → in-stock conversion.
 *
 * The rule the brief sets: reaching the threshold does NOT mean stock exists. An
 * administrator has to state that units physically arrived and how many, so this refuses
 * anything that is not an explicit confirmation with a whole, positive quantity. The
 * number is the administrator's own statement about reality, never a derived one.
 */
export function validateStockConversion(input: ConversionInput): ConversionResult {
  if (input.confirmPhysicalArrival !== true) {
    return {
      ok: false,
      error: "Confirm that the physical stock has arrived before converting this product to In-Stock.",
    };
  }
  const raw =
    typeof input.stockQuantity === "string" && input.stockQuantity.trim() !== ""
      ? Number(input.stockQuantity)
      : input.stockQuantity;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, error: "Enter the actual stock quantity as a whole number." };
  }
  if (raw <= 0) {
    return { ok: false, error: "Enter how many units physically arrived; zero units is not a conversion." };
  }
  if (raw > 1_000_000) {
    return { ok: false, error: "That stock quantity is implausibly large. Enter the real count." };
  }
  return { ok: true, stockQuantity: raw };
}

/** Filters the product management list understands. */
export const PREORDER_PRODUCT_FILTERS = [
  "all",
  "preorder",
  "active_preorder",
  "disabled_preorder",
  "in_stock",
  "approaching",
] as const;
export type PreorderProductFilter = (typeof PREORDER_PRODUCT_FILTERS)[number];

export function isPreorderProductFilter(value: unknown): value is PreorderProductFilter {
  return typeof value === "string" && (PREORDER_PRODUCT_FILTERS as readonly string[]).includes(value);
}

/** Sort keys the management list understands, each mapped to a column of the view. */
export const PREORDER_PRODUCT_SORTS = ["name", "profit", "price", "preorders", "updated"] as const;
export type PreorderProductSort = (typeof PREORDER_PRODUCT_SORTS)[number];

export function isPreorderProductSort(value: unknown): value is PreorderProductSort {
  return typeof value === "string" && (PREORDER_PRODUCT_SORTS as readonly string[]).includes(value);
}

/** Sanitises a search box value: collapse whitespace, cap the length, never build SQL. */
export function sanitizePreorderSearch(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, 120);
}
