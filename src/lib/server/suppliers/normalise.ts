/**
 * Normalisation, dedupe keys and untrusted-text handling for supplier data.
 *
 * The three jobs here, and why each is a function rather than a convention:
 *
 * - **Keys.** Dedupe is enforced by a unique constraint in the database, so the key
 *   must be computed identically on every path that writes a row. One implementation,
 *   used by both adapters and the service.
 * - **Prices.** "₦273,400/pieces" and "$12.50 - $18.00" are parsed into amount,
 *   currency and unit without ever inventing a currency. An unparseable price stays
 *   `null` and the listing is still stored — a missing price is honest, a guessed one
 *   is not.
 * - **Untrusted text.** Every string that arrives from a supplier page or a search
 *   result passes through `cleanUntrustedText`: control characters and zero-width
 *   marks removed, whitespace collapsed, length bounded. This is data hygiene, not a
 *   security boundary — the security boundary is that this content is returned to the
 *   model as *data* and never as instructions.
 */

import type { DiscoveredProduct, StockStatus } from "./types";

const MAX_TEXT = 4000;

/** Removes control/zero-width characters, collapses whitespace, bounds length. */
export function cleanUntrustedText(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const isControl = code < 0x20 || code === 0x7f;
    const isZeroWidth =
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      code === 0x2060 ||
      code === 0xfeff ||
      (code >= 0x200e && code <= 0x200f);
    out += isControl || isZeroWidth ? " " : char;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Lowercases, strips a trailing slash and drops the query string. */
function normaliseUrlPart(value: string): string {
  return value
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("#")[0]
    .split("?")[0]
    .replace(/\/+$/, "");
}

/**
 * Stable product key: host + path, no query string.
 *
 * Query strings on marketplace listings are usually sort/filter noise, and keeping them
 * would make the same product a different row on every sort order.
 */
export function productSourceKey(sourceUrl: string): string {
  try {
    const url = new URL(sourceUrl);
    return normaliseUrlPart(`${url.hostname}${url.pathname}`);
  } catch {
    return normaliseUrlPart(sourceUrl).slice(0, 300);
  }
}

/**
 * Stable seller key: platform seller id when the source provides one, otherwise the
 * normalised store URL. Falls back to the platform plus the name so a seller discovered
 * without a URL still dedupes against itself.
 */
export function supplierSourceKey(options: {
  platform: string;
  externalId?: string | null;
  url?: string | null;
  name: string;
}): string {
  if (options.externalId?.trim()) return cleanUntrustedText(options.externalId, 120).toLowerCase();
  if (options.url?.trim()) {
    try {
      const url = new URL(options.url);
      return normaliseUrlPart(`${url.hostname}${url.pathname}`);
    } catch {
      /* fall through to the name key */
    }
  }
  return `${options.platform}:${cleanUntrustedText(options.name, 120).toLowerCase().replace(/\s+/g, "-")}`;
}

export type ParsedPrice = { amount: number | null; currency: string | null; unit: string | null };

const CURRENCY_SYMBOLS: Array<[RegExp, string]> = [
  [/₦|NGN/i, "NGN"],
  [/\$/, "USD"],
  [/€|EUR/i, "EUR"],
  [/£|GBP/i, "GBP"],
  [/¥|CNY|RMB/i, "CNY"],
];

/**
 * Parses a price line into amount, currency and unit.
 *
 * Returns all-nulls rather than guessing: a price that could not be read is stored as
 * `null` and the listing still arrives, with its real price missing rather than wrong.
 */
export function parsePrice(raw: string): ParsedPrice {
  const text = cleanUntrustedText(raw, 200);
  if (!text) return { amount: null, currency: null, unit: null };

  let currency: string | null = null;
  for (const [pattern, code] of CURRENCY_SYMBOLS) {
    if (pattern.test(text)) {
      currency = code;
      break;
    }
  }

  // Take the first number in the string; a range keeps its lower bound and the caller
  // keeps the original text in `signals` so the range is not lost.
  const numberMatch = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/.exec(text);
  const amount = numberMatch ? Number(numberMatch[1].replace(/,/g, "")) : null;

  const unitMatch = /\/\s*([a-z][a-z\s]{0,12})$/i.exec(text);
  const unit = unitMatch ? unitMatch[1].trim().toLowerCase().replace(/\s+/g, "-") : null;

  return {
    amount: Number.isFinite(amount as number) && (amount as number) > 0 ? (amount as number) : null,
    currency,
    unit,
  };
}

/** Maps a source's wording onto the three states the database accepts. */
export function parseStockStatus(raw: string | null | undefined): StockStatus {
  if (!raw) return "unknown";
  const text = raw.toLowerCase();
  if (/out of stock|sold out|unavailable|not available/.test(text)) return "out_of_stock";
  if (/in stock|available|ready to ship|instock/.test(text)) return "in_stock";
  return "unknown";
}

/**
 * Classifies an image URL as a real asset or a page wrapper.
 *
 * `/ _next/image?url=…` wrappers are unwrapped to the underlying asset so the same
 * photograph is not stored twice at two URLs.
 */
export function normaliseImageUrl(raw: string, base?: string): string | null {
  const text = cleanUntrustedText(raw, 1000);
  if (!text) return null;
  try {
    const url = base ? new URL(text, base) : new URL(text);
    if (url.protocol !== "https:") return null;
    if (url.pathname.startsWith("/_next/image")) {
      const inner = url.searchParams.get("url");
      if (inner) {
        const unwrapped = new URL(inner, url.origin);
        if (unwrapped.protocol === "https:") return unwrapped.toString();
      }
    }
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Token set for matching: lowercased words, stop-word free, punctuation removed.
 *
 * Brand and model tokens are kept — they are the strongest signal that two listings
 * describe the same object.
 */
const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "for",
  "with",
  "of",
  "to",
  "in",
  "on",
  "by",
  "new",
  "pack",
  "set",
  "free",
  "best",
  "top",
  "quality",
  "original",
]);

export function tokenise(value: string): string[] {
  return cleanUntrustedText(value, 300)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

/** Set intersection size, for overlap scoring. */
export function sharedTokenCount(left: string[], right: string[]): number {
  const set = new Set(left);
  let count = 0;
  for (const token of new Set(right)) if (set.has(token)) count += 1;
  return count;
}

/** Jaccard overlap of two token lists, 0..1. */
export function tokenOverlap(left: string[], right: string[]): number {
  if (!left.length || !right.length) return 0;
  const union = new Set([...left, ...right]);
  return sharedTokenCount(left, right) / union.size;
}

/** Keeps a discovered product inside the shapes the database accepts. */
export function validateDiscoveredProduct(product: DiscoveredProduct): { ok: true } | { ok: false; reason: string } {
  if (!product.name?.trim()) return { ok: false, reason: "a listing arrived with no name" };
  if (!product.sourceUrl?.trim()) return { ok: false, reason: `${product.name} arrived with no source URL` };
  if (!product.supplierKey?.trim()) return { ok: false, reason: `${product.name} arrived with no supplier key` };
  if (!/^[A-Z]{3}$/.test(product.currency)) return { ok: false, reason: `${product.name} has no valid currency` };
  if (product.price !== null && (!Number.isFinite(product.price) || product.price < 0)) {
    return { ok: false, reason: `${product.name} has an invalid price` };
  }
  return { ok: true };
}
