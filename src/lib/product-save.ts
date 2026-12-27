/**
 * Product-editor save contracts shared by the UI and its regression tests.
 *
 * The database names below are the names already defined by the pre-order
 * migrations. In particular, supplier costs stay on nextvo_admin_product_details;
 * this module never sends a derived profit value to the database.
 */

import { slugify } from "./format";

export const PRODUCT_SLUG_MAX_LENGTH = 120;

/**
 * Generate a new product slug without changing the shared taxonomy normalizer.
 * The visible form still shows the result, and duplicate checks remain mandatory.
 */
export function slugifyProduct(value: string): string {
  const slug = slugify(value);
  return slug.length > PRODUCT_SLUG_MAX_LENGTH ? slug.slice(0, PRODUCT_SLUG_MAX_LENGTH).replace(/-+$/, "") : slug;
}

export type PreorderSaveInput = {
  isPreorder: boolean;
  accepting: boolean;
  minDays: string;
  maxDays: string;
  message: string;
  supplierCost: string;
  shippingCost: string;
};

/** Returns a user-facing error for a new or draft slug; null means valid. */
export function getProductSlugError(slug: string): string | null {
  if (!slug) return "Enter a product name or URL slug that produces a valid slug.";
  if (slug.length > PRODUCT_SLUG_MAX_LENGTH) return "The product URL slug must be 120 characters or fewer.";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    return "Use lowercase letters, numbers and single hyphens for the product URL slug.";
  }
  return null;
}

export type PreorderSaveConfig = {
  fulfilment_type: "in_stock" | "pre_order";
  preorder_enabled: boolean;
  preorder_delivery_min_days: number;
  preorder_delivery_max_days: number;
  preorder_message: string;
  preorder_supplier_cost_ngn: number | null;
  preorder_supplier_shipping_cost_ngn: number | null;
};

/** These are the defaults declared by 20261217100000_nextvo_preorder_foundation.sql. */
const IN_STOCK_PREORDER_DEFAULTS = {
  fulfilment_type: "in_stock",
  preorder_enabled: false,
  preorder_delivery_min_days: 14,
  preorder_delivery_max_days: 25,
  preorder_message: "",
  preorder_supplier_cost_ngn: null,
  preorder_supplier_shipping_cost_ngn: null,
} satisfies PreorderSaveConfig;

function deliveryDays(raw: string, label: string): number {
  if (raw.trim() === "") throw new Error(`${label} is required.`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a whole number of zero or more.`);
  }
  return value;
}

function supplierCost(raw: string, label: string): number | null {
  // Blank means unknown, not free. A known zero is still a deliberate zero.
  if (raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative NGN amount or left blank.`);
  }
  return value;
}

/**
 * Builds the actual database configuration for either fulfilment mode.
 *
 * Switching to in-stock deliberately resets the old pre-order configuration. The
 * products columns are NOT NULL, so their verified defaults (14/25 and an empty
 * message) are used instead of leaving stale customer-facing pre-order copy behind.
 * A paused pre-order keeps its window, message and costs; only the accepting switch
 * is off.
 */
export function buildPreorderConfig(input: PreorderSaveInput): PreorderSaveConfig {
  if (!input.isPreorder) return { ...IN_STOCK_PREORDER_DEFAULTS };

  const minDays = deliveryDays(input.minDays, "Pre-order minimum delivery days");
  const maxDays = deliveryDays(input.maxDays, "Pre-order maximum delivery days");
  if (maxDays < minDays) {
    throw new Error("Pre-order maximum delivery days must be greater than or equal to the minimum.");
  }
  const message = input.message.trim();
  if (message.length > 1000) throw new Error("The pre-order message must be 1000 characters or fewer.");

  return {
    fulfilment_type: "pre_order",
    preorder_enabled: input.accepting,
    preorder_delivery_min_days: minDays,
    preorder_delivery_max_days: maxDays,
    preorder_message: message,
    preorder_supplier_cost_ngn: supplierCost(input.supplierCost, "Supplier product cost"),
    preorder_supplier_shipping_cost_ngn: supplierCost(input.shippingCost, "Supplier shipping cost"),
  };
}

export type ProductImageSaveFields = {
  url: string;
  uploadedUrl?: string;
  cardUrl?: string;
  cardUploadedUrl?: string;
  file?: unknown;
  cardFile?: unknown;
  backgroundOptions?: Array<{
    url: string;
    uploadedUrl?: string;
    cardUrl?: string;
    cardUploadedUrl?: string;
    file?: unknown;
    cardFile?: unknown;
  }>;
};

function saveImageUrl(primary: string | undefined, uploaded: string | undefined, label: string): string {
  const value = uploaded || primary;
  if (!value || value.startsWith("blob:")) {
    throw new Error(`${label} has not been uploaded to NEXTVO Storage. Retry the image upload before saving.`);
  }
  return value;
}

/**
 * Returns RPC-safe image fields without mutating the editor's photo state.
 *
 * A file that is still selected must have a permanent uploaded URL. A blob URL is
 * never a catalogue image URL, even if it happens to work in the browser preview.
 * Existing HTTPS gallery URLs remain valid and are not rewritten.
 */
export function normalizeProductImageForSave<T extends ProductImageSaveFields>(photo: T): T {
  if (photo.file && !photo.uploadedUrl) {
    throw new Error("A selected product image has not finished uploading. Retry the image upload before saving.");
  }
  const url = saveImageUrl(photo.url, photo.uploadedUrl, "The product image");
  const hasCard = Boolean(photo.cardUrl || photo.cardUploadedUrl || photo.cardFile);
  if (photo.cardFile && !photo.cardUploadedUrl) {
    throw new Error("A selected card image has not finished uploading. Retry the image upload before saving.");
  }
  const cardUrl = hasCard ? saveImageUrl(photo.cardUrl, photo.cardUploadedUrl, "The product card image") : undefined;
  const backgroundOptions = photo.backgroundOptions?.map((background) => {
    if (background.file && !background.uploadedUrl) {
      throw new Error("A selected background image has not finished uploading. Retry the image upload before saving.");
    }
    if (background.cardFile && !background.cardUploadedUrl) {
      throw new Error(
        "A selected background card image has not finished uploading. Retry the image upload before saving.",
      );
    }
    const backgroundUrl = saveImageUrl(background.url, background.uploadedUrl, "A background image");
    const backgroundCardUrl =
      background.cardUrl || background.cardUploadedUrl || background.cardFile
        ? saveImageUrl(background.cardUrl, background.cardUploadedUrl, "A background card image")
        : undefined;
    return { ...background, url: backgroundUrl, cardUrl: backgroundCardUrl };
  });
  return { ...photo, url, cardUrl, backgroundOptions };
}

/** The subset of a Supabase/PostgREST error needed for safe, useful messages. */
export type ProductSaveError = {
  message?: string;
  code?: string;
  details?: string;
  hint?: string;
};

function errorFields(error: unknown): ProductSaveError {
  if (typeof error === "string") return { message: error };
  if (!error || typeof error !== "object") return {};
  const value = error as Record<string, unknown>;
  return {
    message: typeof value.message === "string" ? value.message : undefined,
    code: typeof value.code === "string" ? value.code : undefined,
    details: typeof value.details === "string" ? value.details : undefined,
    hint: typeof value.hint === "string" ? value.hint : undefined,
  };
}

/**
 * Maps database errors without turning every failure into "function not found".
 * Technical details remain available to the development logger; the returned text
 * is intended for the signed-in Admin interface, never for a storefront customer.
 */
export function getProductSaveError(error: unknown): string {
  const candidate = errorFields(error);
  const message = candidate.message ?? "Unknown error";
  const technical = [candidate.message, candidate.details, candidate.hint]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.slice(0, 500))
    .join(" ");
  const withDetails = (friendly: string) =>
    technical && !friendly.includes(technical) ? `${friendly} Technical details: ${technical}` : friendly;

  // A missing audit relation is different from a missing function. Check the
  // relation name explicitly so an unrelated 42P01 is not mislabeled.
  if (/nextvo_product_audit/i.test(technical)) {
    return withDetails(
      "The product audit database dependency is missing. Apply the product-save migration before retrying this save.",
    );
  }
  if (candidate.code === "PGRST202" || (candidate.code === "42883" && /nextvo_admin_save_product/i.test(technical))) {
    return withDetails(
      "The database API could not find the requested save function. Apply the product-save migration and reload the PostgREST schema cache, then retry the same product.",
    );
  }
  if (candidate.code === "42P01") {
    return withDetails(
      "A required database table is missing. Apply the repository migrations and verify the schema before retrying; no success is being assumed.",
    );
  }
  if (/Published product slug cannot be changed/i.test(technical)) {
    return withDetails(
      "A published product keeps its existing URL slug. Restore the original slug before saving; no public URL was changed.",
    );
  }
  if (candidate.code === "23505") {
    if (/slug/i.test(technical)) {
      return withDetails(
        "This product slug already exists. Please choose another slug; no new product was created by the conflicting save.",
      );
    }
    if (/products?_pkey|product.*(?:id|primary)/i.test(technical)) {
      return withDetails(
        "This product ID is already in use. Retry the same save or open the existing product instead of creating another product.",
      );
    }
    return withDetails(
      "A unique database value already exists. Review the conflicting product or variant value before retrying.",
    );
  }
  if (candidate.code === "42501") {
    if (/permission denied for (?:table|schema|function)|definer|owner/i.test(technical)) {
      return withDetails(
        "The database save function does not have the required owner privileges. Apply the product-save migration as the project owner and verify its definer grants before retrying; no success is being assumed.",
      );
    }
    return withDetails(
      "Administrator permission is required to save this product. Sign in with an admin account and retry the same save.",
    );
  }
  // Do not replace an unfamiliar database failure with a generic message: retain
  // its message, detail and hint for the signed-in developer diagnosing the save.
  return withDetails(message);
}

/**
 * True for PostgREST/Postgres errors that represent a rejected database statement.
 * The combined RPC has no exception handler, so these errors roll back its work.
 * Transport failures and unspecified HTTP errors deliberately return false.
 */
export function isProductSaveRollbackError(error: unknown): boolean {
  const candidate = errorFields(error);
  const code = candidate.code;
  if (!code) return false;
  if (code === "PGRST202") return true;
  // SQLSTATE classes that reject the statement before commit. Do not treat an
  // arbitrary five-character transport code (for example ECONN or FETCH) as
  // proof of rollback: a lost response must remain explicitly uncertain.
  return /^[0-9A-Z]{5}$/.test(code) && /^(?:22|23|40|42|55|57|P0)/.test(code);
}

/**
 * Logs only the safe error fields in development. Do not stringify the complete
 * Supabase error/request object: it can contain connection or authorization data.
 */
export function logProductSaveError(error: unknown): void {
  if (process.env.NODE_ENV !== "development") return;
  const candidate = errorFields(error);
  if (!candidate.code && !candidate.message) return;
  console.error("Product save database error", {
    code: candidate.code ?? "unknown",
    message: candidate.message ?? "Unknown error",
    details: candidate.details?.slice(0, 500),
    hint: candidate.hint?.slice(0, 500),
  });
}
