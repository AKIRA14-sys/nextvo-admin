# NEXTVO Storefront Integration Contract

Status: **contract for the storefront team** — the admin repo implements its half; the
storefront repo (`nextvo-shop.vercel.app`) is out of scope for this build and is NOT
modified here. Nothing below is claimed to be live on the storefront side unless it says
so explicitly.

Base URL: `NEXT_PUBLIC_STOREFRONT_URL` (admin QR codes are built from it; missing/invalid
values make QR generation fail loudly rather than print dead codes).

## 1. Product identity QR

- URL shape: `{base}/products/{slug}` — permanent, per product.
- Regeneration: **never per-buyer**. The code is deterministic from
  `(origin, slug)`; two prints of the same product are byte-identical.
- The storefront must serve `GET /products/{slug}` for every published slug.
- **Slug rules** (admin enforces on write): lowercase kebab-case, 1–120 chars,
  `[a-z0-9]` separated by single hyphens. Invalid slugs are rejected, not sanitised
  into something else.
- **Slug changes → redirects**: when an owner renames a slug, the storefront must keep
  the old path working (301 to the new slug). The admin does not manage redirects; it
  only guarantees the new slug's shape. Old QR codes already printed in the world depend
  on this.

## 2. Product payment QR

- URL shape: `{base}/pay/{slug}` — static per product.
- The QR payload contains **no amount, no transaction reference, no buyer data**.
  The storefront must look up the current price server-side by slug at scan time.
- Checkout must create **unique transaction references server-side** (never client-
  generated), verify payment **server-side** with the provider, and treat a scan as
  _intent to pay only_ — scanning is never evidence of payment.
- Paystack runs in **test mode** for this deployment.
- ⚠️ **Known gap**: the storefront `/pay/{slug}` route does not exist yet. The admin
  generates and prints these codes; until the storefront ships the route, the payment QR
  points at a not-yet-built page. This is a documented contract, not a working feature.

## 3. Checkout & payments integrity

- Order creation and payment verification happen server-side on the storefront; the
  admin reads the resulting `orders` rows through Supabase (RLS), never through the
  browser holding a service-role key.
- Webhooks must be idempotent by transaction reference: a duplicate delivery changes
  nothing; a failed payment stays failed; refunds are recorded as rows, never by
  mutating history.
- Verified payment state surfaces in the admin under **Payments**. The order's stored
  `payment_status` column is a convenience field and is never proof of payment.

## 4. Rider / delivery status contract

- Delivery workflow lives in `nextvo_delivery_events` (admin-written), with a closed
  vocabulary: `awaiting_assignment → assigned → accepted → picked_up → in_transit →
delivered | failed | returned`. Append-only, timestamped, admin-scoped.
- `orders.rider_name` / `orders.rider_phone` are display copies for the packing slip;
  they are written alongside an `assigned` event and are not the timeline.
- **Payment status and delivery status are separate vocabularies** and must never be
  written into each other's columns.
- A future rider-facing read API must expose only the authorized delivery rows for that
  rider (no prices, no other orders, no admin notes). Not built in this repo yet.

## 5. Publication sync

- Product visibility is driven by status (`published` vs draft/unpublished) written by
  the owner through the admin; AI draft generation never publishes.
- The storefront must only list/render `published` products, and must respect the
  variant rules below for anything it renders.

## 6. Variant requirements

- `product_variants` write access is repaired by
  `supabase/migrations/20261206120000_repair_product_variant_write_access.sql`
  (RLS-correct; security is not disabled anywhere).
- The storefront must **require variant selection** whenever a product has variants —
  this behaviour is mandatory and must be preserved on any storefront refactor.

## 7. Shared data

Both apps share one Supabase project: `products`, `product_variants`, `orders`,
`order_items`, `categories`, shipping zones and settings. Rules:

- RLS is the boundary; no service-role key ever reaches a browser.
- Admin-scoped rows use `admin_id = auth.uid()`; the storefront never writes admin
  tables and never bypasses RLS.
- Schema changes are additive migrations in `supabase/migrations/` — the storefront
  must not assume columns that no migration has created.
