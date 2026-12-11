/**
 * Ebizan adapter — the local (Nigerian) supplier source.
 *
 * Access model: **public HTML only.** `https://www.ebizan.com/marketplace` is
 * server-rendered and needs no account; `?search=` and `?category=` filter it. Product
 * pages live at `/stores/<seller>/<product>`. Everything this adapter reads is public
 * listing data. It does not log in, does not post, does not solve challenges, and it
 * stops when robots.txt, a 403 or a 429 says so (see `http.ts`).
 *
 * Two honest limitations are recorded in the notes rather than papered over:
 *
 * - Listing cards publish a location for *some* sellers and not others. When it is not
 *   published, `location` is `null`. Nigerian sellers are not assumed from the platform
 *   being Nigerian.
 * - Detail pages are fetched only for the first N listings (`detailPages`), because
 *   each one costs a paced request. Listings beyond that keep listing-level data only
 *   and say so.
 *
 * Parsing leans on the existing, tested `extractSupplierProduct` extractor for detail
 * pages (JSON-LD + Open Graph), so description/price/image extraction is the same code
 * path the manual product importer uses.
 */

import { extractSupplierProduct } from "@/lib/server/product-extractors";
import {
  cleanUntrustedText,
  normaliseImageUrl,
  parsePrice,
  parseStockStatus,
  productSourceKey,
  supplierSourceKey,
} from "./normalise";
import { CrawlerRefusal, fetchPage } from "./http";
import type {
  AdapterContext,
  AdapterOutcome,
  AdapterRequest,
  DiscoveredProduct,
  DiscoveredSupplier,
  SupplierAdapter,
} from "./types";

export const EBIZAN_KEY = "ebizan";
const EBIZAN_ORIGIN = "https://www.ebizan.com";

/** The categories Ebizan publishes. Used to recognise a category token in a card. */
export const EBIZAN_CATEGORIES = [
  "Electronics",
  "Fashion",
  "Home & Living",
  "Food & Beverages",
  "Health & Beauty",
  "Automotive",
  "Office Supplies",
  "Industrial",
  "Sports & Outdoors",
  "Toys & Hobbies",
  "Books & Media",
  "Animal & Pet Supplies",
  "Baby & Kids",
  "Garden & Outdoor",
  "Arts & Crafts",
  "Jewelry & Watches",
  "Agriculture Produce",
  "Services",
  "Others",
] as const;

/**
 * Place names that appear in published seller locations. Recognition is deliberately
 * conservative: a card line is only treated as a location when it names a place we
 * know, or when it has the "street, city" shape. Everything else stays unknown.
 */
const PLACE_PATTERN =
  /\b(lagos|ibadan|aba|abuja|ph|port harcourt|kano|enugu|ibenmo|ikeja|gbaji|gbagi|surulere|lekki|ikoyi|maryland|onitsha|jos|kaduna|benin|warri|calabar|abidjan|accra|dakar|yaounde|douala|nairobi|kampala|south africa|ghana|kenya|china|guangdong|zhejiang|yiwu|guangzhou|shenzhen|baoding|united states|usa|uk|india|pakistan|turkey|dubai|uae)\b/i;
const STREET_SHAPE = /\b[a-z0-9 .-]{3,},\s*[a-z0-9 .-]{3,}/i;

type Card = {
  href: string;
  name: string;
  priceText: string | null;
  category: string | null;
  imageUrl: string | null;
  location: string | null;
  seller: string | null;
  sellerHref: string | null;
  soldCount: number | null;
  rating: number | null;
  reviewCount: number | null;
  stockText: string | null;
};

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Splits card HTML into text lines, so line-shaped facts (location, seller) survive. */
function textLines(html: string): string[] {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|li|span|section)>/gi, "\n")
    .replace(/<[^>]*>/g, " ");
  return decodeEntities(withBreaks)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
}

/**
 * Extracts one listing card from an anchor element.
 *
 * The shape is stable across Ebizan's listing grid: an `<a>` whose href is
 * `/stores/<seller>/<product>`, containing an image, a `<strong>` title, a price line
 * and optional metadata lines. Anything that does not match is skipped rather than
 * coerced — a listing we cannot read is not a listing we invent.
 */
export function parseCard(anchorHtml: string, baseUrl: string): Card | null {
  const hrefMatch = /href="([^"]+)"/i.exec(anchorHtml);
  if (!hrefMatch) return null;
  let href: string;
  try {
    href = new URL(decodeEntities(hrefMatch[1]), baseUrl).toString();
  } catch {
    return null;
  }
  if (!/\/stores\/[^/]+\/[^/]+/.test(new URL(href).pathname)) return null;

  const inner = anchorHtml.slice(anchorHtml.indexOf(">") + 1);

  // Title: <strong> in the grid; fall back to the image alt text.
  const strongMatch = /<strong[^>]*>([\s\S]*?)<\/strong>/i.exec(inner);
  const altMatch = /alt="([^"]*)"/i.exec(inner);
  const name = cleanUntrustedText(stripTags(strongMatch?.[1] ?? altMatch?.[1] ?? ""), 240);
  if (!name) return null;

  const lines = textLines(inner);
  const priceLine = lines.find((line) => /₦|NGN|\$|€|£/.test(line)) ?? null;
  const priceText = priceLine ? priceLine.replace(/^.*?(?=[₦$€£]|NGN)/, "").trim() : null;

  const category =
    EBIZAN_CATEGORIES.find((candidate) => lines.some((line) => line.toLowerCase() === candidate.toLowerCase())) ??
    EBIZAN_CATEGORIES.find((candidate) => lines.some((line) => line.toLowerCase().includes(candidate.toLowerCase()))) ??
    null;

  const imageRaw = /(?:src|data-src)="([^"]+)"/i.exec(inner)?.[1] ?? null;
  const imageUrl = imageRaw ? normaliseImageUrl(decodeEntities(imageRaw), baseUrl) : null;

  const soldMatch = /(\d+)\s*sold/i.exec(inner);
  const ratingMatch = /(\d\.\d)\s*\((\d+)\)/.exec(inner);
  const stockText = /out of stock/i.test(inner) ? "Out of Stock" : /in stock/i.test(inner) ? "In stock" : null;

  // Seller: an inner link to /stores/<seller> that is not the product link itself.
  const sellerHrefMatch = [...inner.matchAll(/<a[^>]+href="(\/stores\/[^"?#]+)"[^>]*>([\s\S]*?)<\/a>/gi)].find(
    (match) => !/\/stores\/[^/]+\/[^/]+/.test(match[1].split("?")[0]),
  );
  const seller = sellerHrefMatch ? cleanUntrustedText(stripTags(sellerHrefMatch[2]), 160) : null;
  const sellerHref = sellerHrefMatch ? new URL(decodeEntities(sellerHrefMatch[1]), baseUrl).toString() : null;

  // Location: a line that names a place, never the title, the price or the category.
  const location =
    lines.find((line) => {
      if (line === name || line === priceText || line === category || line === seller) return false;
      if (/₦|NGN|\$|€|£/.test(line)) return false;
      if (/^\d+\s*sold$/i.test(line)) return false;
      return PLACE_PATTERN.test(line) || STREET_SHAPE.test(line);
    }) ?? null;

  return {
    href,
    name,
    priceText,
    category,
    imageUrl,
    location,
    seller,
    sellerHref,
    soldCount: soldMatch ? Number(soldMatch[1]) : null,
    rating: ratingMatch ? Number(ratingMatch[1]) : null,
    reviewCount: ratingMatch ? Number(ratingMatch[2]) : null,
    stockText,
  };
}

/** Every listing anchor on a listing page, in document order, de-duplicated by href. */
export function parseListingPage(html: string, baseUrl: string): Card[] {
  const cards: Card[] = [];
  const seen = new Set<string>();
  const anchors = html.matchAll(/<a\b[^>]*href="[^"]*\/stores\/[^"]+"[^>]*>[\s\S]*?<\/a>/gi);
  for (const match of anchors) {
    const card = parseCard(match[0], baseUrl);
    if (!card || seen.has(card.href)) continue;
    seen.add(card.href);
    cards.push(card);
  }
  return cards;
}

/** Builds the listing URL for a query/category, only adding parameters that exist. */
export function listingUrl(options: { query?: string; category?: string; origin?: string }): string {
  const url = new URL("/marketplace", options.origin ?? EBIZAN_ORIGIN);
  if (options.query?.trim()) url.searchParams.set("search", options.query.trim());
  if (options.category?.trim()) url.searchParams.set("category", options.category.trim());
  return url.toString();
}

type DetailFacts = {
  description: string | null;
  price: number | null;
  currency: string;
  sku: string | null;
  brand: string | null;
  images: string[];
  stockStatus: "in_stock" | "out_of_stock" | "unknown";
  sellerName: string | null;
  sellerUrl: string | null;
  whatsapp: string | null;
  email: string | null;
  location: string | null;
  variants: string[];
};

/** Reads the seller block and stock line from a product page. */
function parseDetailExtras(
  html: string,
): Omit<DetailFacts, "description" | "price" | "currency" | "sku" | "brand" | "images"> {
  const visible = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");

  const stock = /out of stock/i.test(visible)
    ? ("out_of_stock" as const)
    : /in stock/i.test(visible)
      ? ("in_stock" as const)
      : ("unknown" as const);

  const sellerMatch = /<a[^>]+href="(\/stores\/[^"/?#]+)\/?"[^>]*>([\s\S]*?)<\/a>/i.exec(html);
  const whatsappMatch = /wa\.me\/(\d{8,15})/i.exec(html);
  const emailMatch = /mailto:([^"'?\s]+@[^"'?\s]+)/i.exec(html);

  return {
    stockStatus: stock,
    sellerName: sellerMatch ? cleanUntrustedText(stripTags(sellerMatch[2]), 160) : null,
    sellerUrl: sellerMatch ? new URL(sellerMatch[1], EBIZAN_ORIGIN).toString() : null,
    whatsapp: whatsappMatch ? whatsappMatch[1] : null,
    email: emailMatch ? decodeEntities(emailMatch[1]) : null,
    location: null,
    variants: [],
  };
}

async function readDetail(url: string, ctx: AdapterContext): Promise<DetailFacts | null> {
  try {
    const page = await fetchPage(url, ctx);
    const original = new URL(url);
    const final = new URL(page.url);
    const extracted = extractSupplierProduct(page.html, original, final);
    const extras = parseDetailExtras(page.html);
    return {
      description: extracted.description || null,
      price: extracted.price ? parsePrice(extracted.price).amount : null,
      currency: (extracted.currency || "NGN").toUpperCase().slice(0, 3),
      sku: extracted.sku || null,
      brand: extracted.brand || null,
      images: extracted.images,
      stockStatus: extras.stockStatus,
      sellerName: extras.sellerName || extracted.supplier_name || null,
      sellerUrl: extras.sellerUrl,
      whatsapp: extras.whatsapp,
      email: extras.email,
      location: extras.location,
      variants: extracted.variants,
    };
  } catch (error) {
    // A detail page that refuses does not invalidate the listing: the card data stands
    // and the note says the detail could not be read.
    if (error instanceof CrawlerRefusal && (error.reason === "blocked" || error.reason === "robots_disallowed")) {
      throw error;
    }
    return null;
  }
}

export const ebizanAdapter: SupplierAdapter = {
  key: EBIZAN_KEY,
  label: "Ebizan Marketplace",
  accessMode: "public-html",

  status() {
    return { ready: true, reason: "Public marketplace; robots.txt is checked before every run." };
  },

  async search(request: AdapterRequest, ctx: AdapterContext): Promise<AdapterOutcome> {
    const limit = Math.min(Math.max(request.limit, 1), 40);
    const detailPages = Math.min(Math.max(request.detailPages ?? Math.min(limit, 5), 0), 8);
    const notes: string[] = [];

    let page;
    try {
      page = await fetchPage(listingUrl({ query: request.query, category: request.category }), ctx);
    } catch (error) {
      if (error instanceof CrawlerRefusal) {
        return {
          ok: false,
          failure:
            error.reason === "blocked" || error.reason === "robots_disallowed" || error.reason === "rate_limited"
              ? "refused"
              : "unavailable",
          message: error.message,
        };
      }
      return { ok: false, failure: "unavailable", message: "The Ebizan marketplace page could not be retrieved." };
    }

    const cards = parseListingPage(page.html, page.url).slice(0, limit);
    if (cards.length === 0) {
      notes.push(
        "The listing page returned no readable product cards. The layout may have changed or the query may have no matches.",
      );
    }

    const suppliers: DiscoveredSupplier[] = [];
    const supplierByKey = new Map<string, DiscoveredSupplier>();
    const products: DiscoveredProduct[] = [];

    for (const card of cards) {
      const sellerName = cleanUntrustedText(card.seller ?? "Unknown seller", 160) || "Unknown seller";
      const sellerKey = supplierSourceKey({
        platform: EBIZAN_KEY,
        url: card.sellerHref ?? new URL(card.href).origin,
        name: sellerName,
      });
      if (!supplierByKey.has(sellerKey)) {
        const supplier: DiscoveredSupplier = {
          sourcePlatform: EBIZAN_KEY,
          sourceKey: sellerKey,
          name: sellerName,
          country: null,
          location: card.location,
          website: card.sellerHref ?? null,
          sourceUrl: card.sellerHref ?? null,
          verification: null,
          contact: {},
          status: "active",
        };
        supplierByKey.set(sellerKey, supplier);
        suppliers.push(supplier);
      } else if (card.location) {
        const existing = supplierByKey.get(sellerKey);
        if (existing && !existing.location) existing.location = card.location;
      }

      const parsed = parsePrice(card.priceText ?? "");
      const signals: Record<string, unknown> = {};
      if (card.soldCount !== null) signals.sold_count_published = card.soldCount;
      if (card.rating !== null) signals.rating_published = card.rating;
      if (card.reviewCount !== null) signals.review_count_published = card.reviewCount;
      if (card.priceText) signals.price_text_as_published = card.priceText;
      signals.evidence = "Published on the listing page. Not a sales figure.";

      products.push({
        sourcePlatform: EBIZAN_KEY,
        sourceKey: productSourceKey(card.href),
        supplierKey: sellerKey,
        supplierName: sellerName,
        name: card.name,
        description: null,
        category: card.category,
        brand: null,
        sku: null,
        price: parsed.amount,
        currency: parsed.currency ?? "NGN",
        priceUnit: parsed.unit,
        images: card.imageUrl ? [card.imageUrl] : [],
        variants: [],
        stockStatus: parseStockStatus(card.stockText),
        stockNote: card.stockText,
        moq: null,
        shipping: null,
        countryOfOrigin: null,
        location: card.location,
        signals,
        sourceUrl: card.href,
      });
    }

    // Enrich the first N listings from their detail pages: description, SKU, brand,
    // extra images, stock line and seller contact.
    let pagesFetched = 0;
    for (const product of products.slice(0, detailPages)) {
      const detail = await readDetail(product.sourceUrl, ctx);
      pagesFetched += 1;
      if (!detail) {
        notes.push(`Detail page unreadable for "${product.name}"; listing-level data only.`);
        continue;
      }
      product.description = detail.description;
      product.sku = detail.sku;
      product.brand = detail.brand;
      product.stockStatus = detail.stockStatus;
      product.variants = detail.variants;
      if (detail.price !== null) {
        product.price = detail.price;
        product.currency = detail.currency;
      }
      if (detail.images.length) {
        product.images = Array.from(new Set([...product.images, ...detail.images])).slice(0, 8);
      }
      const supplier = supplierByKey.get(product.supplierKey);
      if (supplier) {
        if (detail.sellerName) supplier.name = detail.sellerName;
        if (detail.sellerUrl) supplier.website = detail.sellerUrl;
        if (detail.whatsapp || detail.email) {
          supplier.contact = {
            ...(detail.whatsapp ? { whatsapp: detail.whatsapp } : {}),
            ...(detail.email ? { email: detail.email } : {}),
          };
        }
      }
      if (detail.location) product.location = detail.location;
    }

    if (detailPages > 0 && products.length > detailPages) {
      notes.push(
        `${products.length - detailPages} listing(s) kept listing-level data only; detail pages are fetched for the first ${detailPages} to stay within the pacing limit.`,
      );
    }

    return { ok: true, products, suppliers, pagesFetched, notes };
  },
};
