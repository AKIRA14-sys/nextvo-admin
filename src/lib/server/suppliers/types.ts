/**
 * Supplier discovery — the adapter contract.
 *
 * A "source" is a place products can be discovered from. Ebizan is the first local
 * (Nigeria-first) source; the international source is a signed B2B API. Every source
 * speaks the same three verbs and returns the same record shape, so the crawler, the
 * matcher, the database writer and the ZENITSU tools never learn a marketplace's
 * idiosyncrasies and never special-case one vendor.
 *
 * Two rules are baked into the types rather than left to each adapter to remember:
 *
 * 1. **Nothing is invented.** Every field except `source`, `source_product_id` and
 *    `source_name` is nullable. An adapter that does not know a price says `null`; it
 *    does not send `0`. The difference matters: `0` reads as "free", `null` reads as
 *    "not stated", and the crawler records the currency separately so an unknown price
 *    can never be silently treated as Naira.
 * 2. **A listing is untrusted text.** `identity`/`category`/`description` come from a
 *    third party and are sanitised and fenced (see `sanitise.ts`) before they are either
 *    stored or shown to the model.
 */

/** The verb set every adapter implements. */
export type SupplierSourceId = "ebizan" | "international";

/** One supplier (a seller business) as published by a source. */
export type DiscoveredSupplier = {
  /** Stable id at the source, e.g. Ebizan's `business.id`. */
  sourceId: string;
  name: string;
  /** Free-text address/country exactly as published. Never normalised away. */
  address?: string | null;
  /** Country inferred from the address, or null when it cannot be inferred honestly. */
  country?: string | null;
  /** True only when the listing actually evidences a Nigerian location. */
  nigeriaVerified?: boolean;
  /** Source listing URL for the supplier, when one exists. */
  url?: string | null;
};

/** One product listing as published by a source, before any normalisation. */
export type DiscoveredProduct = {
  /** Stable id at the source — the idempotency key on the way into the database. */
  sourceId: string;
  name: string;
  description?: string | null;
  category?: string | null;
  /** The supplier, when the source nests it. May be absent; resolved separately. */
  supplier?: DiscoveredSupplier | null;
  /** The price exactly as listed, or null when the source does not state one. */
  price?: number | null;
  /**
   * The currency exactly as stated, or null.
   *
   * Null is not "NGN". Ebizan publishes bare integers with no currency field, so an
   * adapter records `null` and the caller must not assume Naira. A price with an unknown
   * currency is reported as "amount, currency not stated", never converted.
   */
  currency?: string | null;
  /** Whether the listing states the item is in stock. Null when it says nothing. */
  inStock?: boolean | null;
  /** Stock on hand when the source publishes a number. */
  stockQuantity?: number | null;
  /** Variant labels when the source publishes them (size/colour/etc.). */
  variants?: string[];
  /** Absolute image URLs, filtered to http(s) and deduplicated. */
  imageUrls?: string[];
  /** Canonical public URL of the listing. */
  url?: string | null;
  /** ISO timestamp the source says the listing was created/last changed, if given. */
  listedAt?: string | null;
};

/** A page of products plus what the source says about the rest. */
export type DiscoveryPage = {
  products: DiscoveredProduct[];
  /** The source's total match count, when it reports one. */
  total?: number | null;
  /** The next page number to request, or null when this was the last page. */
  nextPage?: number | null;
};

/** What a crawl is asked to do. */
export type DiscoveryQuery = {
  /** Free-text term. */
  search?: string;
  /** A category name as the source spells it. */
  category?: string;
  /** 1-based page. */
  page?: number;
  /** Page size. Adapters clamp this to something sane. */
  limit?: number;
};

/**
 * A source adapter.
 *
 * `id` and `label` describe the source; `isConfigured` reports honestly whether the
 * source can be reached at all (an unconfigured signed API returns false and the crawler
 * records `not_configured` rather than pretending it found nothing). `discover` pages
 * through listings; `details` reads one listing; `categories` lists what the source
 * offers.
 */
export type SupplierAdapter = {
  id: SupplierSourceId;
  label: string;
  /** True when the source can be called (credentials present / endpoint public). */
  isConfigured: () => boolean;
  /** Human-readable reason it is not configured, for an honest status line. */
  notConfiguredReason?: string;
  discover: (query: DiscoveryQuery, signal?: AbortSignal) => Promise<DiscoveryPage>;
  details?: (sourceId: string, signal?: AbortSignal) => Promise<DiscoveredProduct | null>;
  categories?: (signal?: AbortSignal) => Promise<{ name: string; count?: number | null }[]>;
};
