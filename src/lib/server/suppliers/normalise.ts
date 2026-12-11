/**
 * Normalising a discovered listing into the shape the database stores.
 *
 * The single most important rule here, and the reason this is a module rather than a few
 * lines inside the crawler: **it never converts money and never invents a value.**
 *
 * Ebizan publishes prices as bare integers with no currency field. The tempting bug is to
 * assume Naira because the marketplace is Nigerian and write `price_ngn = 54054054`. That
 * number is not Naira — the supplier behind it is in China — and a converted balance sheet
 * built on a guessed currency is worse than no figure at all. So:
 *
 *   - a price with no stated currency is stored with `currency = null`, and the tools
 *     render it as "amount listed, currency not stated";
 *   - no FX rate is ever applied; the amount is kept exactly as published;
 *   - a missing stock count is `null`, not `0`.
 */

import type { DiscoveredProduct } from "./types";
import { inferCountry, isSafeHttpUrl, sanitiseDescription, sanitiseName } from "./sanitise";

export type NormalisedProduct = {
  source: string;
  source_product_id: string;
  name: string;
  description: string;
  category: string | null;
  price: number | null;
  currency: string | null;
  in_stock: boolean | null;
  stock_quantity: number | null;
  variants: string[];
  image_urls: string[];
  source_url: string | null;
  supplier: {
    source_id: string | null;
    name: string;
    address: string | null;
    country: string | null;
    nigeria_verified: boolean;
  } | null;
  listed_at: string | null;
  /** The text used for fuzzy matching; built from name + category only. */
  match_text: string;
  warnings: string[];
};

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Currencies we are willing to record verbatim. Anything else is treated as "not stated". */
const KNOWN_CURRENCIES = new Set(["NGN", "USD", "EUR", "GBP", "CNY", "INR", "TRY", "AED", "KES", "GHS", "ZAR"]);

function normaliseCurrency(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return KNOWN_CURRENCIES.has(code) ? code : null;
}

export function normaliseProduct(source: string, product: DiscoveredProduct): NormalisedProduct {
  const warnings: string[] = [];

  const name = sanitiseName(product.name);
  const description = sanitiseDescription(product.description ?? "");

  const price = finiteNumber(product.price);
  if (price !== null && price < 0) warnings.push("The listing published a negative price.");

  const currency = normaliseCurrency(product.currency);
  if (price !== null && price > 0 && currency === null) {
    warnings.push("A price was listed without a currency; it is stored as stated and not converted.");
  }

  const imageUrls = Array.from(new Set((product.imageUrls ?? []).filter(isSafeHttpUrl)));

  const stockQuantity = finiteNumber(product.stockQuantity);
  let inStock: boolean | null = null;
  if (typeof product.inStock === "boolean") inStock = product.inStock;
  else if (stockQuantity !== null) inStock = stockQuantity > 0;

  let supplier: NormalisedProduct["supplier"] = null;
  if (product.supplier && product.supplier.name) {
    const address = product.supplier.address ?? null;
    const inferred = inferCountry(address);
    supplier = {
      source_id: product.supplier.sourceId ?? null,
      name: sanitiseName(product.supplier.name),
      address,
      // Prefer what the adapter verified; fall back to inference from the address.
      country: product.supplier.country ?? inferred.country,
      nigeria_verified: product.supplier.nigeriaVerified ?? inferred.nigeriaVerified,
    };
  }

  const variants = (product.variants ?? []).map((v) => sanitiseName(v)).filter(Boolean);

  const matchText = [name, product.category ?? ""].filter(Boolean).join(" ");

  return {
    source,
    source_product_id: String(product.sourceId),
    name,
    description,
    category: product.category ? sanitiseName(product.category) : null,
    price: price !== null && price >= 0 ? price : null,
    currency,
    in_stock: inStock,
    stock_quantity: stockQuantity,
    variants,
    image_urls: imageUrls,
    source_url: isSafeHttpUrl(product.url) ? product.url : null,
    supplier,
    listed_at: typeof product.listedAt === "string" ? product.listedAt : null,
    match_text: matchText,
    warnings,
  };
}

/**
 * A human price line that never lies about currency.
 *
 * Used by the ZENITSU tools so the model can only ever say what is true: a known
 * currency is formatted with it, an unknown one is labelled as not stated.
 */
export function priceLabel(price: number | null, currency: string | null): string {
  if (price === null) return "price not published";
  const amount = new Intl.NumberFormat("en-NG", { maximumFractionDigits: 2 }).format(price);
  return currency ? `${currency} ${amount}` : `${amount} (currency not stated by the source)`;
}
