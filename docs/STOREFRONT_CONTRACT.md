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

## 8. Pre-order contract

Implemented by `supabase/migrations/20261217100000_nextvo_preorder_foundation.sql`,
`20261217110000_nextvo_preorder_capture.sql`,
`20261217120000_nextvo_preorder_fulfilment_admin.sql` and
`20261217130000_nextvo_preorder_notifications.sql`. **No storefront file was changed;
nothing here is live on the storefront side.** This section is the contract that side
must implement when it picks pre-orders up.

### 8.1 Identifying a pre-order product

Read these columns on `products` (all exist; none may be assumed before the migration
above is applied to the shared project):

| Column                       | Meaning                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `fulfilment_type`            | `in_stock` (default) or `pre_order`. The single local-vs-overseas flag.           |
| `is_preorder`                | Generated: `fulfilment_type = 'pre_order'`. Use this to branch.                   |
| `preorder_enabled`           | Owner has paused accepting new pre-orders. False → do not sell it as a pre-order. |
| `preorder_delivery_min_days` | Lower bound of the delivery window (default 14).                                  |
| `preorder_delivery_max_days` | Upper bound of the delivery window (default 25).                                  |
| `preorder_message`           | Owner-edited customer-facing message (may be empty).                              |

- **Existing products are `in_stock`.** Nothing becomes a pre-order unless the owner
  changes it in the admin; the storefront must not infer pre-order status from stock
  levels, price or age.
- When `is_preorder` is true the product is **overseas**; `in_stock` is **local**.
  These two must never be merged into one "ships in N days" concept — the acknowledgement
  in 8.4 applies only to the overseas case.
- `preorder_enabled = false` means the storefront must not accept new pre-orders for it
  (hide the buy action or show the owner's pause state); it does not affect orders
  already placed.

### 8.2 Delivery estimates

- The **window** (`min_days`–`max_days`) is the promise made at purchase time.
- After purchase, per-order estimates live on the order's fulfilment snapshot
  (`nextvo_order_item_fulfilment.estimated_delivery_date`, `actual_delivery_date`) and
  are maintained by administrators. They are **never** derived by the storefront.
- A customer-facing status/tracking view does not exist yet — the fulfilment table is
  admin-scoped by RLS. The storefront's order page must rely on the WhatsApp messages
  (section 8.6) until a customer-scoped read is built (listed as future work in the
  delivery report). **Do not widen the fulfilment table's RLS to anon to get there.**

### 8.3 The pre-order message

- `preorder_message` is written by the owner in the admin (importer or product editor).
  The storefront renders it verbatim when it is non-empty; when empty, it renders the
  window itself ("estimated 14–25 days"). The storefront must not rewrite, truncate or
  localise the owner's wording server-side.

### 8.4 Customer acknowledgement before payment

Mandatory for every `is_preorder` product, before checkout can proceed:

1. show the delivery window and `preorder_message`;
2. require an explicit, separate confirmation from the buyer (a checkbox or equivalent
   that is **not** pre-ticked and **not** bundled into the terms-and-conditions tick);
3. only then allow payment.

The acknowledgement is a storefront behaviour; nothing in this repo can enforce it. It is
a launch blocker for selling pre-orders: an unacknowledged overseas order is a dispute
waiting to happen.

### 8.5 Preserving fulfilment in the order

- At purchase, the storefront's order write causes the capture trigger to snapshot per
  item: fulfilment type, supplier cost, selling price, estimated profit, window, message
  and a null status (`nextvo_order_item_fulfilment`, one row per order item).
- **Changing a product's fulfilment later never rewrites placed orders.** The snapshot
  is the order's truth; the product row is the catalogue's truth. The storefront must
  not join a placed order back to `products` to decide how to display it.
- Mixed orders are normal: an in-stock item has **no** fulfilment row (its progress is
  the order's own dispatch state); a pre-order item has one. Rendering must handle both.
- Payment confirmation is the webhook → `nextvo_verified_payments` → trigger path only.
  The storefront never writes `status` on the fulfilment row, and its client-informed
  `orders.payment_status` is never proof of anything.

### 8.6 What the customer already receives

The admin sends four WhatsApp templates through the gated notification service (payment
confirmed, tracking available, five-day transit update, arrived in Nigeria), from the
admin's own server side. The storefront does not send them and must not duplicate them;
a customer who also sees an in-app status should treat WhatsApp as the notification
channel of record.

### 8.7 Never visible to a customer

`supplier_cost`, `supplier_shipping_cost`, `total_supplier_cost`, `estimated_profit`,
and everything on `nextvo_admin_product_details` / `nextvo_admin_product_economics` are
admin-only (RLS + column grants). They must never appear in any storefront payload,
page, image alt text or structured data — including "estimated profit" as a marketing
line. The threshold-to-stock conversion (section 8.8) is likewise admin-only.

### 8.8 Threshold → stock conversion is an admin act

When a product reaches the configured number of paid pre-orders (default 5), the admin
screen offers conversion; conversion **requires** the owner to confirm physical arrival
and type the real received quantity. Reaching the threshold never makes stock appear —
the storefront's `stock_quantity` changes only when that confirmation happens, so the
storefront never needs pre-order-aware stock logic beyond respecting `in_stock`
quantities as they are.

### 8.9 Admin APIs behind this contract (for integration)

Server-side, admin-session-gated, in this repo:

| Endpoint                         | Purpose                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `GET /api/preorders`             | Pre-order products: window, message, costs, profit, counts, threshold state. |
| `POST /api/preorders`            | Threshold, pause/resume accepting, convert-to-stock (guarded).               |
| `GET /api/preorders/orders`      | Dashboard counts + order list (search/filter/pagination).                    |
| `GET /api/preorders/orders/{id}` | One order: lines, payment verdict, history, communication log.               |
| `POST /api/preorders/orders`     | Status change (matrix-validated) and tracking save (validated).              |

They are admin screens' own APIs — documented here so a future storefront integration
knows exactly which shapes exist rather than re-deriving them. A customer-facing subset
must be a **new**, narrowly-scoped read (specific columns, RLS-scoped to the order's
owner), not these endpoints with the admin check removed.
