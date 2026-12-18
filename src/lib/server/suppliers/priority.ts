/**
 * Sourcing priorities — in evidence order, never in assumption order.
 *
 * The owner's rule: prefer Nigerian supply, put Ibadan high-stock first within it,
 * then other Nigerian candidates, then international, and never pretend a silent
 * seller is local. Everything here classifies only what a source actually published
 * (seller location / supplier country / stock status). A missing field is `unknown`
 * and stays last — "the platform is Nigerian" is not evidence about a seller, so a
 * card with no published location is never promoted.
 *
 * Pure functions: the research route and any future listing surface sort with these;
 * nothing here reads the network or the database.
 */

export type SourcingTier = "ibadan_high_stock" | "nigeria" | "international" | "unknown";

/** Lower sorts first. */
const TIER_RANK: Record<SourcingTier, number> = {
  ibadan_high_stock: 0,
  nigeria: 1,
  international: 2,
  unknown: 3,
};

export const SOURCING_TIER_LABELS: Record<SourcingTier, string> = {
  ibadan_high_stock: "Ibadan · in stock",
  nigeria: "Nigerian seller",
  international: "International",
  unknown: "Location not published",
};

/**
 * Nigerian place names as published by the sources (same conservative list the
 * Ebizan card reader uses). Recognition is word-boundary and case-insensitive.
 */
const NIGERIAN_PLACE =
  /\b(lagos|ibadan|aba|abuja|ph|port harcourt|kano|enugu|ibenmo|ikeja|gbaji|gbagi|surulere|lekki|ikoyi|maryland|onitsha|jos|kaduna|benin|warri|calabar)\b/i;

const IBADAN_PLACE = /\bibadan\b/i;

/** Non-Nigerian places/countries the sources publish. */
const INTERNATIONAL_PLACE =
  /\b(abidjan|accra|dakar|yaounde|douala|nairobi|kampala|south africa|ghana|kenya|china|guangdong|zhejiang|yiwu|guangzhou|shenzhen|baoding|united states|usa|uk|india|pakistan|turkey|dubai|uae)\b/i;

const NIGERIA_COUNTRY = /\bnigeria\b/i;

export type SourcingSignals = {
  location?: string | null;
  country?: string | null;
  /** `in_stock` | `out_of_stock` | `unknown` — only `in_stock` counts as high stock. */
  stockStatus?: string | null;
};

/** Classifies one candidate from its published signals. Never guesses. */
export function classifySourcing(signals: SourcingSignals): SourcingTier {
  const location = signals.location ?? "";
  const country = signals.country ?? "";
  const nigerianLocation = NIGERIAN_PLACE.test(location);
  const nigerian = nigerianLocation || NIGERIA_COUNTRY.test(country);

  if (nigerian && IBADAN_PLACE.test(location) && signals.stockStatus === "in_stock") {
    return "ibadan_high_stock";
  }
  if (nigerian) return "nigeria";
  if (INTERNATIONAL_PLACE.test(location) || INTERNATIONAL_PLACE.test(country)) return "international";
  // No published evidence either way: unknown, and unknown never outranks a known tier.
  return "unknown";
}

/**
 * Stable sort by tier: within a tier the incoming order (e.g. confidence) is kept,
 * so ranking by evidence never scrambles the matcher's own scoring.
 */
export function prioritiseBySourcing<T>(rows: readonly T[], tierOf: (row: T) => SourcingTier): T[] {
  return rows
    .map((row, index) => ({ row, index, rank: TIER_RANK[tierOf(row)] }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.row);
}

/** Reads the nested supplier fields a research match row carries (object or array form). */
export function signalsFromMatch(row: unknown): SourcingSignals {
  const record = (row ?? {}) as Record<string, unknown>;
  const productRaw = record.supplier_product;
  const product = (Array.isArray(productRaw) ? productRaw[0] : productRaw) as
    Record<string, unknown> | null | undefined;
  const supplierRaw = product?.supplier;
  const supplier = (Array.isArray(supplierRaw) ? supplierRaw[0] : supplierRaw) as
    Record<string, unknown> | null | undefined;
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
  return {
    location: text(supplier?.location),
    country: text(supplier?.country),
    stockStatus: text(product?.stock_status),
  };
}
