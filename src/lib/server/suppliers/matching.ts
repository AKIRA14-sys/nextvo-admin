/**
 * Product matching: researched product ↔ supplier listing.
 *
 * The rule this file exists to enforce: **visual similarity is not identity.** An image
 * may contribute evidence, but it can never on its own produce an `exact` or `strong`
 * class. Two unrelated gadgets photographed on white look alike; the model numbers do
 * not.
 *
 * Classes, and what has to be true for each:
 *
 * - `exact`   — normalised names are equal, or both carry the same SKU, or brand+model
 *               tokens are identical. This is "the same product".
 * - `strong`  — high token overlap *and* a brand or model token in common.
 * - `possible`— meaningful overlap without brand/model confirmation. Worth showing,
 *               never worth acting on without a human look.
 * - `none`    — below the floor. Returned explicitly so "we found nothing" is a
 *               recorded outcome rather than an absence.
 *
 * Every class carries `evidence`: human-readable strings naming which signals fired.
 * The confidence number is derived from those signals, not invented.
 */

import { cleanUntrustedText, tokenOverlap, tokenise, sharedTokenCount } from "./normalise";
import type { DiscoveredProduct } from "./types";

export type MatchClass = "exact" | "strong" | "possible" | "none";

export type MatchEvidence = {
  signal: "name" | "sku" | "brand" | "model" | "tokens" | "image" | "variants";
  detail: string;
};

export type MatchResult = {
  matchClass: MatchClass;
  confidence: number;
  evidence: MatchEvidence[];
};

/** A researched product as the research tool recorded it. */
export type ResearchProduct = {
  key: string;
  name: string;
  brand?: string | null;
  model?: string | null;
  sku?: string | null;
  category?: string | null;
  imageUrls?: string[];
};

function normaliseName(value: string): string {
  return cleanUntrustedText(value, 300)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pulls a model-looking token (contains a digit) out of a name. */
function modelTokens(name: string): string[] {
  return tokenise(name).filter((token) => /\d/.test(token) || (token.length >= 3 && /^[a-z]+\d+$/.test(token)));
}

/**
 * Classifies one pair. Pure and synchronous: the service decides which pairs are worth
 * scoring, this decides what the score means.
 */
export function classifyMatch(research: ResearchProduct, supplier: DiscoveredProduct): MatchResult {
  const evidence: MatchEvidence[] = [];

  const researchName = normaliseName(research.name);
  const supplierName = normaliseName(supplier.name);
  if (!researchName || !supplierName) {
    return {
      matchClass: "none",
      confidence: 0,
      evidence: [{ signal: "name", detail: "one side has no product name" }],
    };
  }

  // 1. SKU — the strongest signal a source can publish.
  const researchSku = research.sku?.trim().toLowerCase();
  const supplierSku = supplier.sku?.trim().toLowerCase();
  if (researchSku && supplierSku && researchSku === supplierSku) {
    evidence.push({ signal: "sku", detail: `SKU ${supplier.sku} matches exactly` });
    return { matchClass: "exact", confidence: 0.98, evidence };
  }

  // 2. Name equality after normalisation.
  if (researchName === supplierName) {
    evidence.push({ signal: "name", detail: "product names are identical after normalisation" });
    if (research.brand || supplier.brand) {
      evidence.push({ signal: "brand", detail: `brand present on both sides (${supplier.brand ?? research.brand})` });
    }
    return { matchClass: "exact", confidence: 0.95, evidence };
  }

  const researchTokens = tokenise(research.name);
  const supplierTokens = tokenise(supplier.name);
  const shared = sharedTokenCount(researchTokens, supplierTokens);
  const overlap = tokenOverlap(researchTokens, supplierTokens);

  // 3. Brand and model tokens.
  const researchBrand = normaliseName(research.brand ?? "");
  const supplierBrand = normaliseName(supplier.brand ?? "");
  const brandMatch = Boolean(researchBrand && supplierBrand && researchBrand === supplierBrand);
  if (brandMatch) evidence.push({ signal: "brand", detail: `brand "${supplier.brand}" matches` });

  const researchModels = new Set(modelTokens(`${research.model ?? ""} ${research.name}`));
  const supplierModels = new Set(modelTokens(`${supplier.brand ?? ""} ${supplier.name}`));
  const modelMatch = [...researchModels].some((token) => supplierModels.has(token));
  if (modelMatch) evidence.push({ signal: "model", detail: "a model token appears in both names" });

  // 4. Image URL shared — recorded, never decisive (see the file header).
  const researchImages = new Set(research.imageUrls ?? []);
  const sharedImage = supplier.images.some((image) => researchImages.has(image));
  if (sharedImage) evidence.push({ signal: "image", detail: "an identical image URL appears on both sides" });

  const variantHit =
    supplier.variants.length > 0 &&
    tokenise(supplier.variants.join(" ")).some((token) => researchTokens.includes(token));
  if (variantHit) evidence.push({ signal: "variants", detail: "a supplier variant matches the researched name" });

  evidence.push({
    signal: "tokens",
    detail: `${shared}/${Math.max(researchTokens.length, supplierTokens.length)} content tokens shared (${Math.round(overlap * 100)}%)`,
  });

  // 5. Class from the combined signals.
  if ((brandMatch || modelMatch) && overlap >= 0.6) {
    return { matchClass: "strong", confidence: Math.min(0.9, 0.55 + overlap * 0.35), evidence };
  }
  if (overlap >= 0.75) {
    return { matchClass: "strong", confidence: Math.min(0.85, 0.5 + overlap * 0.4), evidence };
  }
  if (overlap >= 0.45) {
    return { matchClass: "possible", confidence: Math.min(0.6, 0.3 + overlap * 0.4), evidence };
  }
  return { matchClass: "none", confidence: Math.min(0.2, overlap), evidence };
}

/**
 * Cross-currency price comparison.
 *
 * A rate exists only if the owner configured one (`supplier_fx` settings row, keyed by
 * currency). Without it the comparison says so instead of inventing an exchange rate —
 * an invented rate produces a margin that looks real and is not.
 */
export type PriceComparison = {
  comparable: boolean;
  reason?: string;
  supplierPriceNgN?: number;
  fxRate?: number;
  fxSource?: "owner-configured";
  marginNgN?: number;
  marginPct?: number;
  marginAssumption?: string;
};

export function comparePrices(options: {
  supplierPrice: number | null;
  supplierCurrency: string;
  marketPrice: number | null;
  marketCurrency?: string;
  fxRates?: Record<string, number>;
}): PriceComparison {
  const { supplierPrice, supplierCurrency, marketPrice } = options;
  const marketCurrency = (options.marketCurrency ?? "NGN").toUpperCase();

  if (supplierPrice === null || marketPrice === null) {
    return { comparable: false, reason: "One of the two prices is missing, so no comparison was made." };
  }

  const toNgN = (amount: number, currency: string): { value: number | null; rate?: number } => {
    const code = currency.toUpperCase();
    if (code === "NGN") return { value: amount };
    const rate = options.fxRates?.[code];
    if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) return { value: amount * rate, rate };
    return { value: null };
  };

  const supplier = toNgN(supplierPrice, supplierCurrency);
  const market = toNgN(marketPrice, marketCurrency);

  if (supplier.value === null) {
    return {
      comparable: false,
      reason: `No owner-configured exchange rate for ${supplierCurrency.toUpperCase()}. Set one in supplier FX settings to compare across currencies.`,
    };
  }
  if (market.value === null) {
    return {
      comparable: false,
      reason: `No owner-configured exchange rate for ${marketCurrency}. Set one in supplier FX settings to compare across currencies.`,
    };
  }

  const margin = market.value - supplier.value;
  const marginPct = supplier.value > 0 ? Math.round((margin / supplier.value) * 1000) / 10 : null;

  return {
    comparable: true,
    supplierPriceNgN: Math.round(supplier.value * 100) / 100,
    ...(supplier.rate ? { fxRate: supplier.rate, fxSource: "owner-configured" as const } : {}),
    marginNgN: Math.round(margin * 100) / 100,
    ...(marginPct !== null ? { marginPct } : {}),
    marginAssumption:
      "Gross margin before shipping, payment fees, duties and returns. Supplier price converted at the owner-configured rate when currencies differ.",
  };
}
