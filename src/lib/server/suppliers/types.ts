/**
 * Shared shapes for the supplier discovery system.
 *
 * Two rules govern these types:
 *
 * 1. **Everything here came from a source page.** A field that was not published is
 *    `null`, never a guess. `location` in particular is never defaulted to Nigeria:
 *    Ebizan lists sellers in China next to sellers in Lagos, and a crawler that assumed
 *    otherwise would eventually tell the owner a Chinese factory is in Ikeja.
 * 2. **Adapters are pluggable, the service is not.** Each supplier source implements
 *    `SupplierAdapter`; persistence, dedupe, rate limiting and audit live in
 *    `service.ts` once, so a new source cannot forget one of them.
 */

export type AccessMode = "public-html" | "api" | "permitted-html";

export type StockStatus = "in_stock" | "out_of_stock" | "unknown";

/** A seller as the source publishes it. */
export type DiscoveredSupplier = {
  sourcePlatform: string;
  /** Stable key: platform seller id when known, otherwise the normalised seller URL. */
  sourceKey: string;
  name: string;
  country: string | null;
  location: string | null;
  website: string | null;
  sourceUrl: string | null;
  verification: string | null;
  /** Publicly published contact details only (WhatsApp, e-mail). */
  contact: Record<string, string>;
  status: "active" | "inactive" | "unknown";
};

/** A listing as the source publishes it. */
export type DiscoveredProduct = {
  sourcePlatform: string;
  /** Stable key: normalised source URL path. */
  sourceKey: string;
  /** `sourceKey` of the supplier that sells it. */
  supplierKey: string;
  supplierName: string;
  name: string;
  description: string | null;
  category: string | null;
  brand: string | null;
  sku: string | null;
  price: number | null;
  currency: string;
  priceUnit: string | null;
  images: string[];
  variants: string[];
  stockStatus: StockStatus;
  stockNote: string | null;
  moq: string | null;
  shipping: string | null;
  countryOfOrigin: string | null;
  location: string | null;
  /** Public indicators exactly as stated: sold counts, ratings, badges. Never sales. */
  signals: Record<string, unknown>;
  sourceUrl: string;
};

export type AdapterRequest = {
  query?: string;
  category?: string;
  /** Hard cap on listings returned. The service clamps this before it reaches an adapter. */
  limit: number;
  /** How many listing detail pages may be fetched for enrichment. 0 = listing data only. */
  detailPages?: number;
};

export type AdapterContext = {
  env: NodeJS.ProcessEnv;
  /** Injected so tests never touch the network. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Injected so tests do not really wait for the pacing interval. */
  sleep?: (ms: number) => Promise<void>;
  /** Non-secret source row from `nextvo_supplier_sources`, when the adapter needs it. */
  sourceRow?: SourceRow | null;
};

export type SourceRow = {
  key: string;
  label: string;
  kind: "local" | "international";
  base_url: string | null;
  access_mode: AccessMode;
  enabled: boolean;
  config: Record<string, unknown>;
};

export type AdapterOutcome =
  | {
      ok: true;
      products: DiscoveredProduct[];
      suppliers: DiscoveredSupplier[];
      pagesFetched: number;
      /** Anything the adapter could not determine, said plainly. */
      notes: string[];
    }
  | {
      ok: false;
      /** `refused` = access rule said no. `unavailable` = network/source problem. `misconfigured` = setup. */
      failure: "refused" | "unavailable" | "misconfigured";
      message: string;
    };

export type SupplierAdapter = {
  key: string;
  label: string;
  accessMode: AccessMode;
  /** Cheap check before any network I/O: is this adapter usable in this environment? */
  status(ctx: AdapterContext): { ready: boolean; reason: string };
  search(request: AdapterRequest, ctx: AdapterContext): Promise<AdapterOutcome>;
};
