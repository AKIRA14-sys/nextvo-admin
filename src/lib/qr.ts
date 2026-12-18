import QRCode from "qrcode";

/**
 * Permanent product QR codes — deterministic, storage-free.
 *
 * Two distinct identities per product, never confused:
 *
 *   1. Product identity QR  → `${storefront}/products/{slug}`
 *      Identifies the product for every customer, forever. Generated from the canonical
 *      URL only, so the same product always yields byte-identical input and therefore
 *      the same QR — edits that do not change the slug cannot change the code, no
 *      buyer-specific data is ever embedded, and there is no QR table to duplicate.
 *
 *   2. Product payment QR   → `${storefront}/pay/{slug}`
 *      A static, reusable destination for the product's payment page. It carries no
 *      amount and no transaction reference on purpose: the price is read server-side by
 *      the storefront at scan time, and every checkout creates its own transaction
 *      reference. A scan is never proof of payment.
 *
 * If the slug changes, the storefront owns the redirect from the old slug (documented
 * in docs/STOREFRONT_CONTRACT.md); the QR for the new slug is simply regenerated from
 * the new canonical URL by re-opening this screen — nothing here stores history.
 */

/** Slug rules shared with the storefront: lowercase kebab, 1–120 chars. */
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidProductSlug(slug: string): boolean {
  const value = slug.trim();
  return value.length >= 1 && value.length <= 120 && SLUG_PATTERN.test(value);
}

/** Normalises the storefront origin: scheme required, no trailing slash. */
export function qrStorefrontOrigin(raw: string | undefined | null): string {
  const value = (raw ?? "").trim();
  if (!value) return "";
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return withScheme.replace(/\/+$/, "");
}

/**
 * Canonical product page URL. Throws on an unusable slug rather than generating a QR
 * that points nowhere — a missing slug is a bug to surface, not a code to print.
 */
export function productIdentityUrl(storefrontOrigin: string, slug: string): string {
  const origin = qrStorefrontOrigin(storefrontOrigin);
  const value = slug.trim();
  if (!origin) throw new Error("Storefront URL is not configured.");
  if (!isValidProductSlug(value)) throw new Error("Product has no valid slug yet.");
  return `${origin}/products/${encodeURIComponent(value)}`;
}

/** Canonical, reusable payment destination for a product (no amount, no reference). */
export function productPaymentUrl(storefrontOrigin: string, slug: string): string {
  const origin = qrStorefrontOrigin(storefrontOrigin);
  const value = slug.trim();
  if (!origin) throw new Error("Storefront URL is not configured.");
  if (!isValidProductSlug(value)) throw new Error("Product has no valid slug yet.");
  return `${origin}/pay/${encodeURIComponent(value)}`;
}

export type ProductQr = {
  identityUrl: string;
  paymentUrl: string;
  identityQr: string;
  paymentQr: string;
};

/**
 * Renders both PNG data URLs for one product. Fixed encoder settings (margin, size,
 * error correction) keep the output stable across renders of the same URL.
 */
export async function buildProductQr(
  storefrontOrigin: string | undefined | null,
  slug: string,
  options: { width?: number } = {},
): Promise<ProductQr> {
  const origin = qrStorefrontOrigin(storefrontOrigin);
  const identityUrl = productIdentityUrl(origin, slug);
  const paymentUrl = productPaymentUrl(origin, slug);
  const width = options.width ?? 260;
  const encoder = { margin: 1, width, errorCorrectionLevel: "M" as const };
  const [identityQr, paymentQr] = await Promise.all([
    QRCode.toDataURL(identityUrl, encoder),
    QRCode.toDataURL(paymentUrl, encoder),
  ]);
  return { identityUrl, paymentUrl, identityQr, paymentQr };
}

/** Downloads a PNG data URL under a stable, product-derived filename. */
export function downloadQrDataUrl(dataUrl: string, filename: string): void {
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Prints one QR via an offscreen iframe — no popup, so it works from the mobile
 * Admin without being blocked. The label printed under the code is the URL itself.
 */
export function printQrDataUrl(dataUrl: string, label: string): void {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.position = "fixed";
  frame.style.right = "0";
  frame.style.bottom = "0";
  frame.style.width = "0";
  frame.style.height = "0";
  frame.style.border = "0";
  frame.srcdoc = `<!doctype html><html><head><title>${label}</title></head><body style="font-family:sans-serif;text-align:center;padding:24px"><img src="${dataUrl}" width="280" height="280" alt="QR code"/><p style="font-size:12px;word-break:break-all">${label}</p></body></html>`;
  document.body.appendChild(frame);
  frame.onload = () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    window.setTimeout(() => frame.remove(), 60_000);
  };
}
