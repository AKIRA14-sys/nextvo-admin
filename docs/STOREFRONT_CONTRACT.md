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
`20261217120000_nextvo_preorder_fulfilment_admin.sql`,
`20261217130000_nextvo_preorder_notifications.sql`, and the file-only
`20261228120000_nextvo_preorder_storefront_contract.sql` alignment migration. **No
storefront file was changed; nothing here is live on the storefront side.** This section
is the contract that side must implement when it picks pre-orders up. See
`docs/preorder-admin-integration.md` for the exact response allowlist and manual
migration steps.

### 8.1 Identifying a pre-order product

Read these columns on `products` (all exist; none may be assumed before the migration
above is applied to the shared project):

| Column                       | Meaning                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `fulfilment_type`            | `in_stock` (default) or `pre_order`. The single local-vs-overseas flag.              |
| `is_preorder`                | Generated: `fulfilment_type = 'pre_order'`. Use this to branch.                      |
| `preorder_enabled`           | Owner has paused accepting new pre-orders. False → do not sell it as a pre-order.    |
| `preorder_delivery_min_days` | Whole-number lower bound; active pre-orders require at least 1 (default 14).         |
| `preorder_delivery_max_days` | Whole-number upper bound; must be greater than or equal to the minimum (default 25). |
| `preorder_message`           | Owner-edited customer-facing message (may be empty).                                 |

- **Existing products are `in_stock`.** Nothing becomes a pre-order unless the owner
  changes it in the admin; the storefront must not infer pre-order status from stock
  levels, price or age.
- When `is_preorder` is true the product is **overseas**; `in_stock` is **local**.
  These two must never be merged into one "ships in N days" concept — the acknowledgement
  in 8.4 applies only to the overseas case.
- A new pre-order purchase requires `fulfilment_type = 'pre_order'`,
  `preorder_enabled = true`, and `active = true`. `preorder_enabled = false` means the
  storefront must not accept new pre-orders for it (hide the buy action or show the
  owner's pause state); it does not affect orders already placed. An in-stock row must
  never be treated as accepting pre-orders merely because a legacy switch is true.

### 8.2 Delivery estimates

- The **window** (`preorder_delivery_min_days`–`preorder_delivery_max_days`) is the promise made at purchase time. Both values are whole numbers; the minimum is at least 1 and the maximum is at least the minimum.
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

`preorder_supplier_cost_ngn`, `preorder_supplier_shipping_cost_ngn`,
`supplier_cost`, `supplier_shipping_cost`, `total_supplier_cost`, `estimated_profit`,
and everything on `nextvo_admin_product_details` / `nextvo_admin_product_economics` are
admin-only (RLS + column grants). They must never appear in any storefront payload,
page, image alt text or structured data — including "estimated profit" as a marketing
line. Use only the five public preorder columns in §8.1; never join the private details
or economics views for a customer response. Overseas supplier shipping is separate from
any local delivery fee included in the displayed selling price. The threshold-to-stock
conversion (section 8.8) is likewise admin-only.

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

### 8.10 Reconciliation verdict — storefront `014_preorder_storefront_adapter.sql`

**Status: reconciled — NOT APPLIED. Verdict recorded here; no storefront file was
changed and no SQL from either side was executed against any database.** (Read-only
clone of `AKIRA14-sys/dropshipping-storefront` compared column-by-column against
`20261217100000_nextvo_preorder_foundation.sql`,
`20261217110000_nextvo_preorder_capture.sql` and
`20261217120000_nextvo_preorder_fulfilment_admin.sql`.)

**Verdict: `014` must not be applied to the shared project as written.** It proposes a
second, incompatible vocabulary for the same concepts. On a shared database the two
sides collide silently: `014` guards its check constraint by name
(`products_fulfilment_type_check`) while the Admin migration drops and re-adds the same
constraint name unconditionally — so whichever runs first decides the accepted values,
and the other side's writes start failing with no error at apply time.

#### Column-by-column

| Concept              | Storefront `014`                                                                                                                                                                                                                               | Admin (authoritative, §8.1)                                                                                                                                                                                                                                             | Verdict                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product type column  | `fulfilment_type` default `'IN_STOCK'`                                                                                                                                                                                                         | `fulfilment_type` default `'in_stock'`                                                                                                                                                                                                                                  | **Case conflict** — one column, two value conventions                                                                                                                                                                                                                                                                                                          |
| Type values          | check `('IN_STOCK', 'PRE_ORDER')`                                                                                                                                                                                                              | check `('in_stock', 'pre_order')`                                                                                                                                                                                                                                       | **Incompatible** — Admin capture trigger tests `= 'pre_order'`, so UPPERCASE products silently get no fulfilment row                                                                                                                                                                                                                                           |
| Enabled flag         | `pre_order_enabled`                                                                                                                                                                                                                            | `preorder_enabled`                                                                                                                                                                                                                                                      | **Name conflict** — `014`'s SELECT of this name fails against the Admin schema (and vice versa)                                                                                                                                                                                                                                                                |
| Estimate minimum     | `pre_order_estimate_min_days`                                                                                                                                                                                                                  | `preorder_delivery_min_days`                                                                                                                                                                                                                                            | **Name conflict**                                                                                                                                                                                                                                                                                                                                              |
| Estimate maximum     | `pre_order_estimate_max_days`                                                                                                                                                                                                                  | `preorder_delivery_max_days`                                                                                                                                                                                                                                            | **Name conflict**                                                                                                                                                                                                                                                                                                                                              |
| Customer message     | `pre_order_message`                                                                                                                                                                                                                            | `preorder_message`                                                                                                                                                                                                                                                      | **Name conflict**                                                                                                                                                                                                                                                                                                                                              |
| Range constraint     | min 1–120, max ≤180, requires enabled                                                                                                                                                                                                          | active pre-orders: whole-number min ≥1, max ≥min; dormant in-stock values preserved; no arbitrary caps                                                                                                                                                                  | Storefront must follow the Admin rule; do not add a conflicting second policy                                                                                                                                                                                                                                                                                  |
| Generated flag       | (client derives)                                                                                                                                                                                                                               | `is_preorder` generated stored                                                                                                                                                                                                                                          | Compatible — client may keep deriving                                                                                                                                                                                                                                                                                                                          |
| Global kill switch   | `store_settings.pre_order_enabled`                                                                                                                                                                                                             | none (per-product pause + admin API)                                                                                                                                                                                                                                    | Storefront-local extra; harmless if renamed into its own space, but it is not a shared control                                                                                                                                                                                                                                                                 |
| Snapshot location    | columns added to `order_items`                                                                                                                                                                                                                 | separate table `nextvo_order_item_fulfilment` (PK `order_item_id`)                                                                                                                                                                                                      | **Structural conflict** — two stores of purchase-time truth for the same item                                                                                                                                                                                                                                                                                  |
| Snapshot contents    | type, window days, message, ack, delivery-date range                                                                                                                                                                                           | type, window, message, costs, profit, status, tracking, dates, transit stamp                                                                                                                                                                                            | Admin table is the contract's snapshot (§8.5); `014` duplicates part of it and omits the admin-only fields (correctly — §8.7)                                                                                                                                                                                                                                  |
| Status vocabulary    | `fulfilment_status` check: `local, pending, pre_order_confirmed, waiting_for_supplier, ordered_from_supplier, awaiting_supplier_dispatch, in_transit, arrived_nigeria, with_speedaf, out_for_delivery, delivered, delayed, cancelled_refunded` | `nextvo_preorder_statuses.code` (lowercase, FK-enforced): `preorder_confirmed, waiting_to_order, ordered_from_supplier, awaiting_supplier_dispatch, in_transit_from_china, arrived_in_nigeria, with_speedaf, out_for_delivery, delivered, delayed, cancelled, refunded` | **Incompatible** — only 6 of 13 values match; `pre_order_confirmed` ≠ `preorder_confirmed`, `waiting_for_supplier` ≠ `waiting_to_order`, `in_transit` ≠ `in_transit_from_china`, `arrived_nigeria` ≠ `arrived_in_nigeria`, `cancelled_refunded` splits into `cancelled` + `refunded`; `local`/`pending` have no Admin codes (Admin stores NULL before payment) |
| History              | `fulfilment_history` jsonb array on `order_items`                                                                                                                                                                                              | `nextvo_order_fulfilment_events` append-only table with `seq`                                                                                                                                                                                                           | Different mechanisms — two histories would disagree                                                                                                                                                                                                                                                                                                            |
| Tracking fields      | `supplier_tracking_*`, `local_tracking_*`, `tracking_updated_at` on `order_items`                                                                                                                                                              | `supplier_tracking_*`, `speedaf_tracking_*`, `last_verified_tracking_update` on the fulfilment table                                                                                                                                                                    | Name conflict **and** ownership conflict: §8.2/§8.5 make tracking admin-entered; the storefront writing it violates the contract                                                                                                                                                                                                                               |
| Delivery dates       | `estimated_delivery_start`/`_end`, derived at checkout (`current_date + min/max`)                                                                                                                                                              | single `estimated_delivery_date` + `actual_delivery_date`, maintained by admins                                                                                                                                                                                         | Ownership conflict: §8.2 says per-order estimates are **never derived by the storefront** (the purchase-time promise is the window, not a derived date)                                                                                                                                                                                                        |
| Acknowledgement      | `pre_order_ack_at`, `pre_order_ack_text` on `order_items` + server-side gate (errcode 42023) in `create_checkout_order`                                                                                                                        | none (ack is a storefront behaviour per §8.4)                                                                                                                                                                                                                           | Compatible — the gate implements §8.4 correctly and is the strongest part of `014`; keep it                                                                                                                                                                                                                                                                    |
| Checkout function    | replaces `create_checkout_order` with a 6-arg version (5-arg call sites preserved)                                                                                                                                                             | Admin does not own this function                                                                                                                                                                                                                                        | Storefront-owned — fine, but its snapshot INSERT must stop writing the duplicated `order_items` fulfilment columns                                                                                                                                                                                                                                             |
| Payment-advance step | app-side idempotent UPDATE to `pre_order_confirmed`                                                                                                                                                                                            | trigger `nextvo_mark_preorder_confirmed_trg` on `nextvo_verified_payments` → `preorder_confirmed`                                                                                                                                                                       | Redundant **and** divergent — the Admin trigger already advances the real row from the trusted ledger; a second path writing a different code splits the state                                                                                                                                                                                                 |

#### What a rebase of `014` must do (for the storefront session — not performed here)

1. Use lowercase `in_stock` / `pre_order` everywhere (values, checks, comparisons —
   including `preorder-contract.ts`'s `toUpperCase() === "PRE_ORDER"` probe).
2. Rename the product columns to the Admin names: `preorder_enabled`,
   `preorder_delivery_min_days`, `preorder_delivery_max_days`, `preorder_message`.
3. Drop the `order_items` fulfilment snapshot columns, status check and history array —
   the Admin capture trigger already writes `nextvo_order_item_fulfilment` on the same
   insert — and drop the app-side payment UPDATE: `nextvo_verified_payments` already
   advances `preorder_confirmed`.
4. Adopt `nextvo_preorder_statuses` codes verbatim as the only status vocabulary; keep
   `NULL` before payment (no `local`/`pending` codes).
5. Remove storefront-written tracking columns; tracking is admin-entered (§8.2/§8.5).
6. Do not derive `estimated_delivery_*` dates at checkout; render the purchase-time
   window (`preorder_delivery_min_days`–`preorder_delivery_max_days` + `preorder_message`) per §8.2/§8.3.
7. Keep the acknowledgement gate and the 6-arg `create_checkout_order` — they implement
   §8.4 as written.
8. Follow the Admin's active-preorder rule: whole-number minimum ≥1 and maximum ≥minimum.
   Do not add a second conflicting constraint or arbitrary 120/180-day policy. Dormant
   in-stock values are preserved but are not a customer-facing preorder promise.

Until that rebase exists, the storefront's pre-order SELECTs (`pre_order_enabled` etc.)
cannot run against the shared schema, and applying `014` would break the Admin capture
path rather than integrate with it.
