/**
 * Product-editor save contracts shared by the UI and its regression tests.
 *
 * The database names below are the names already defined by the pre-order
 * migrations. In particular, supplier costs stay on nextvo_admin_product_details;
 * this module never sends a derived profit value to the database.
 */

import { slugify } from "./format";
import { PREORDER_MESSAGE_MAX_LENGTH } from "./preorder";
import type { FulfilmentType } from "../types/database";

export type { FulfilmentType } from "../types/database";

export const PRODUCT_SLUG_MAX_LENGTH = 120;
const MAX_DATABASE_INTEGER = 2_147_483_647;
const MAX_SUPPLIER_COST_NGN = 9_999_999_999.99;

// Parse decimal input without using Number's rounding to decide whether a value has
// too many fractional digits. The exponent is only used to calculate the decimal
// scale; the final database value is still an ordinary finite JavaScript number.
type DecimalParts = { value: number; zero: boolean; scale: number };
const DECIMAL_INPUT = /^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/;
const DECIMAL_INPUT_PARTS = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

function decimalParts(raw: unknown): DecimalParts | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  if (!DECIMAL_INPUT.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  const match = DECIMAL_INPUT_PARTS.exec(text);
  if (!match) return null;
  const integer = match[2] ?? "";
  const fraction = match[3] ?? match[4] ?? "";
  const digits = `${integer}${fraction}`;
  const exponent = match[5] ? Number(match[5]) : 0;
  // Avoid pathological input causing excessive work. Any such value is outside the
  // database ranges anyway (apart from an exact zero, which is harmless to reject).
  if (digits.length > 1000 || !Number.isSafeInteger(exponent) || Math.abs(exponent) > 10_000) return null;
  const significant = digits.replace(/^0+/, "");
  const zero = significant === "";
  let scale = fraction.length - exponent;
  if (!zero) {
    const trailingZeros = /0+$/.exec(significant)?.[0].length ?? 0;
    scale -= trailingZeros;
  }
  return { value, zero, scale };
}

function isWholeDecimal(parts: DecimalParts): boolean {
  return parts.zero || parts.scale <= 0;
}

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

/**
 * Canonical, camelCase public pre-order configuration used inside Admin.
 *
 * This type deliberately has no supplier-cost fields. The database mapping is
 * performed only by buildPreorderRpcConfig; public/Storefront mapping is performed
 * only by toStorefrontPreorderResponse.
 */
export type PreorderConfig = {
  fulfilmentType: FulfilmentType;
  preorderEnabled: boolean;
  deliveryMinDays: number;
  deliveryMaxDays: number;
  preorderMessage: string;
};

export type PrivatePreorderCosts = {
  supplierCostNgn: number | null;
  supplierShippingCostNgn: number | null;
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

/**
 * The RPC boundary uses the existing database names. Delivery fields and private
 * costs are optional because an in-stock update intentionally omits them: omitted
 * JSON keys mean "preserve the saved value" in the existing RPC contract.
 */
export type PreorderSaveConfig = {
  fulfilment_type: FulfilmentType;
  preorder_enabled: boolean;
  preorder_delivery_min_days?: number;
  preorder_delivery_max_days?: number;
  preorder_message?: string;
  // These two admin-only values are routed by the guarded writer to the private
  // details sidecar; they are not public products columns or Storefront fields.
  preorder_supplier_cost_ngn?: number | null;
  preorder_supplier_shipping_cost_ngn?: number | null;
};

function deliveryDays(raw: string, label: string): number {
  if (raw.trim() === "") throw new Error(`${label} is required.`);
  const parts = decimalParts(raw);
  const value = parts?.value;
  if (
    !parts ||
    value === undefined ||
    !isWholeDecimal(parts) ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_DATABASE_INTEGER
  ) {
    throw new Error(`${label} must be a whole number of at least 1 and no greater than ${MAX_DATABASE_INTEGER}.`);
  }
  return value;
}

function supplierCost(raw: string, label: string): number | null {
  // Blank means unknown, not free. A known zero is still a deliberate zero.
  if (raw.trim() === "") return null;
  const parts = decimalParts(raw);
  const value = parts?.value;
  if (!parts || value === undefined || value < 0) {
    throw new Error(`${label} must be a non-negative NGN amount or left blank.`);
  }
  if (value > MAX_SUPPLIER_COST_NGN) {
    throw new Error(`${label} exceeds the database NGN limit.`);
  }
  // Check the original decimal scale, not a rounded IEEE-754 approximation. Thus
  // 1.2300 is valid, while 1.2300000000000001 is not silently rounded to 1.23.
  if (!parts.zero && parts.scale > 2) {
    throw new Error(`${label} must have at most two decimal places.`);
  }
  return value;
}

/**
 * Build the complete public configuration for a product whose mode is pre_order.
 * Use buildPreorderRpcConfig for either mode; an in-stock update must not invent
 * replacement delivery values or erase dormant saved configuration.
 */
export function buildPreorderConfig(input: PreorderSaveInput): PreorderConfig {
  if (!input.isPreorder) {
    throw new Error("A complete pre-order configuration requires fulfilment mode pre_order.");
  }
  const minDays = deliveryDays(input.minDays, "Pre-order minimum delivery days");
  const maxDays = deliveryDays(input.maxDays, "Pre-order maximum delivery days");
  if (maxDays < minDays) {
    throw new Error("Pre-order maximum delivery days must be greater than or equal to the minimum.");
  }
  const message = input.message.trim();
  if (message.length > PREORDER_MESSAGE_MAX_LENGTH) {
    throw new Error(`The pre-order message must be ${PREORDER_MESSAGE_MAX_LENGTH} characters or fewer.`);
  }

  return {
    fulfilmentType: "pre_order",
    preorderEnabled: input.accepting,
    deliveryMinDays: minDays,
    deliveryMaxDays: maxDays,
    preorderMessage: message,
  };
}

/** Private costs are validated and mapped separately from public product data. */
export function buildPrivatePreorderCosts(input: PreorderSaveInput): PrivatePreorderCosts {
  return {
    supplierCostNgn: supplierCost(input.supplierCost, "Private supplier product cost"),
    supplierShippingCostNgn: supplierCost(input.shippingCost, "Private supplier shipping cost"),
  };
}

/**
 * Build the existing five-argument RPC's admin-only p_preorder configuration.
 *
 * For in-stock products, send only the mode and the forced-off accepting switch.
 * This is important: the SQL writer treats omitted keys as preservation, so old
 * delivery estimates, messages and private costs survive a mode change instead of
 * being replaced with defaults. The database trigger/constraint also prevents an
 * in-stock row from accepting new pre-orders.
 */
export function buildPreorderRpcConfig(input: PreorderSaveInput): PreorderSaveConfig {
  if (!input.isPreorder) {
    return { fulfilment_type: "in_stock", preorder_enabled: false };
  }
  const config = buildPreorderConfig(input);
  const costs = buildPrivatePreorderCosts(input);
  return {
    fulfilment_type: config.fulfilmentType,
    preorder_enabled: config.preorderEnabled,
    preorder_delivery_min_days: config.deliveryMinDays,
    preorder_delivery_max_days: config.deliveryMaxDays,
    preorder_message: config.preorderMessage,
    preorder_supplier_cost_ngn: costs.supplierCostNgn,
    preorder_supplier_shipping_cost_ngn: costs.supplierShippingCostNgn,
  };
}

/** Exact public database-field allowlist for the Storefront contract. */
export const PUBLIC_PREORDER_COLUMNS = [
  "fulfilment_type",
  "preorder_enabled",
  "preorder_delivery_min_days",
  "preorder_delivery_max_days",
  "preorder_message",
] as const;

/**
 * Map a complete Admin configuration to public product JSON. There is deliberately
 * no private-cost parameter or spread here, making supplier costs impossible to
 * leak through this response mapper.
 */
export function toStorefrontPreorderResponse(
  config: PreorderConfig,
): Record<(typeof PUBLIC_PREORDER_COLUMNS)[number], unknown> {
  return {
    fulfilment_type: config.fulfilmentType,
    preorder_enabled: config.preorderEnabled,
    preorder_delivery_min_days: config.deliveryMinDays,
    preorder_delivery_max_days: config.deliveryMaxDays,
    preorder_message: config.preorderMessage,
  };
}

/** Shared active-preorder window predicate used by the editor and notice preview. */
export function isValidPreorderWindow(minDays: unknown, maxDays: unknown): boolean {
  const minParts = decimalParts(minDays);
  const maxParts = decimalParts(maxDays);
  if (!minParts || !maxParts || !isWholeDecimal(minParts) || !isWholeDecimal(maxParts)) return false;
  const min = minParts.value;
  const max = maxParts.value;
  return (
    Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= 1 && max >= min && max <= MAX_DATABASE_INTEGER
  );
}

/** Dynamic, customer-safe preview text; it never includes private economics. */
export function preorderNoticePreview(
  input: Pick<PreorderSaveInput, "isPreorder" | "accepting" | "minDays" | "maxDays" | "message">,
): string {
  if (!input.isPreorder) return "In-stock product. No pre-order delivery notice is shown.";
  if (!input.accepting) return "Pre-orders are paused. No new pre-orders are being accepted.";
  const minDays = Number(input.minDays);
  const maxDays = Number(input.maxDays);
  const validWindow = isValidPreorderWindow(input.minDays, input.maxDays);
  const windowText = validWindow ? `${minDays}–${maxDays} days` : "enter a valid delivery window";
  const message = input.message.trim();
  if (!message) return `Estimated delivery: ${windowText}.`;
  // Never present custom copy as a ready customer notice while the window is invalid.
  return `${message} Estimated delivery: ${windowText}.`;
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
