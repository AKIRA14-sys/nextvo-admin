# Pre-order Admin / Storefront integration contract

**Status:** repository implementation and file-only SQL migration.
**Branch:** `arena/4b541220-nextvo-admin`
**Verification boundary:** no Supabase connection was available or used. No SQL was executed, no migration was applied, no catalogue product was changed, and no live Admin/Storefront integration was verified. The Storefront repository was not modified.

## 1. One contract, two representations

The authoritative database vocabulary is:

```ts
type FulfilmentType = "in_stock" | "pre_order";
```

Admin uses a camelCase `PreorderConfig` inside the editor and handoff flow. The mapping at the database boundary is deliberate and one-to-one:

| Admin `PreorderConfig` field | Public `products` column     |
| ---------------------------- | ---------------------------- |
| `fulfilmentType`             | `fulfilment_type`            |
| `preorderEnabled`            | `preorder_enabled`           |
| `deliveryMinDays`            | `preorder_delivery_min_days` |
| `deliveryMaxDays`            | `preorder_delivery_max_days` |
| `preorderMessage`            | `preorder_message`           |

`is_preorder` remains a generated database convenience column (`fulfilment_type = 'pre_order'`); it is not a second mode setting. The old Storefront aliases `pre_order_enabled`, `pre_order_estimate_*`, `pre_order_message`, and uppercase `PRE_ORDER`/`IN_STOCK` are not part of this contract.

The public response mapper in `src/lib/product-save.ts` emits only the five columns above. It has no supplier-cost or profit input and no spread of a private details row. The handoff parser uses the same camelCase names, retains invalid primitive active values for editor review, rejects malformed structured/non-finite values instead of turning them into blanks, and does not round money during parsing.

## 2. Mode is not the accepting switch

- `fulfilment_type` describes how a future order is fulfilled: local/in-stock or overseas/pre-order.
- `preorder_enabled` describes whether new pre-orders are currently accepted. It does not select the fulfilment mode.
- An in-stock write forces `preorder_enabled = false`. The database trigger and the guarded RPC both enforce this, including direct SQL writes.
- Switching an in-stock row to `pre_order` without an explicit accepting value starts paused. It never inherits a stale `true` value.
- Switching to in-stock preserves the saved delivery window, customer message, and private costs as dormant configuration. It does not reset them to 14/25, blank them, or clear costs. A later deliberate switch to pre-order starts paused unless the accepting switch is explicitly supplied.
- The editor keeps the accepting checkbox independent while modes are toggled. The RPC still forces the database switch off for an in-stock save.
- Existing order-item fulfilment snapshots are never rewritten by a product edit or mode change.

## 3. Validation and private economics

For an active pre-order:

- minimum and maximum delivery estimates must be whole numbers within the existing PostgreSQL `integer` range;
- minimum must be at least **1**;
- maximum must be greater than or equal to minimum;
- `preorder_message` is at most 1000 characters;
- supplier product cost and supplier shipping cost must be finite, non-negative NGN amounts with at most two decimal places and within the existing `numeric(12,2)` limit, or blank/unknown.

Blank cost means unknown, not free; an entered zero remains a known zero. Values are validated rather than rounded into a different estimate or cost. Decimal text is checked before conversion to a database number, so excess fractional precision and non-finite numeric literals are rejected rather than rounded. For an active pre-order, an explicitly supplied null/blank delivery window is invalid; only an omitted key preserves the saved value. Invalid or discarded dormant in-stock inputs are not cast or used to overwrite saved values.

`preorder_supplier_cost_ngn` and `preorder_supplier_shipping_cost_ngn` belong only to the protected `nextvo_admin_product_details` sidecar. They are never columns on public `products`, and they must not appear in public product JSON, Storefront responses, customer pages, image alt text, or structured data. Estimated profit is Admin-only and derived from the selling price; it is not an input.

Overseas supplier shipping is distinct from any local delivery fee already included in the displayed selling price. The Admin labels these separately so one is never confused with the other.

## 4. RPC contract — signatures unchanged

The editor continues to call the existing five-argument combined RPC:

```text
nextvo_admin_save_product_with_preorder(
  p_product jsonb,
  p_private jsonb,
  p_images jsonb default '[]'::jsonb,
  p_variants jsonb default '[]'::jsonb,
  p_preorder jsonb default '{}'::jsonb
) returns uuid
```

The existing standalone guarded writer also keeps its signature:

```text
nextvo_admin_save_product_preorder(p_product_id uuid, p_config jsonb) returns jsonb
```

No caller or signature migration is required. The combined wrapper calls the replaced standalone writer in the same database statement, so a rejected secondary write rolls back product, image, variant, details, and preorder changes together. The browser-generated product UUID and same-ID retry behavior are unchanged.

For an in-stock editor save, `p_preorder` contains only:

```json
{ "fulfilment_type": "in_stock", "preorder_enabled": false }
```

Omitted keys mean “preserve the saved value”; key presence is not confused with an omitted key. For a pre-order save, the Admin-only RPC payload maps the five public fields and the two private cost fields; the database writer stores those costs only in the private sidecar. This combined RPC argument is not a public Storefront response. The accepting-only management API sends only `preorder_enabled`, after verifying that the product is already a pre-order. Active pre-order windows reject explicit null/blank values, accepting switches must be JSON booleans, and costs are not silently rounded to `numeric(12,2)`.

## 5. File-only SQL migration

Created:

```text
supabase/migrations/20261228120000_nextvo_preorder_storefront_contract.sql
```

It does not add or rename columns, does not create duplicate preorder fields, and does not change table grants or RLS policies. It:

1. replaces the old window constraint with an active-preorder rule (`min >= 1`, `max >= min`) while allowing dormant in-stock values to be preserved;
2. adds an accepting-invariant check and a before-insert/update trigger that forces accepting off for in-stock writes;
3. replaces the standalone writer body without changing its signature, including partial-update preservation, strict active-preorder validation, and safe mode transitions; in-stock writes ignore dormant replacement values before casting and force only the accepting switch off;
4. uses `NOT VALID` initially when legacy rows need review, so applying the file does not rewrite catalogue records. If existing data already satisfies a rule, the migration validates that constraint; otherwise it emits a warning and leaves it `NOT VALID`.

There is intentionally no down migration: restoring the old writer could restore destructive clearing of saved preorder settings.

### Manual application steps for the database owner

These are instructions only; they were **not performed** in this task.

1. Take the normal Supabase backup/snapshot and confirm the existing foundation, capture, and `20261227215457_nextvo_product_save_transaction_repair` migrations are present. Do not rerun the already-applied `20261227215457` alignment migration.
2. Review legacy rows before validation. In particular, look for active preorders with `preorder_delivery_min_days < 1` or `preorder_delivery_max_days < preorder_delivery_min_days`, and in-stock rows with `preorder_enabled = true`. Correct only through an explicitly authorized Admin workflow; do not bulk-reset products or erase their saved configuration.
3. Apply `20261228120000_nextvo_preorder_storefront_contract.sql` once as the Supabase project owner, using the normal migration/SQL-editor process. Its transaction rolls back if a required object is missing.
4. Read any warnings. If a constraint remains `NOT VALID`, resolve the listed legacy rows deliberately, then have the owner validate that specific constraint; do not blindly validate invalid data. The exact owner review/validation statements are:

   ```sql
   alter table public.products validate constraint products_preorder_window_check;
   alter table public.products validate constraint products_preorder_accepting_check;
   ```

   Run these only after the corresponding review query returns no violations.

5. Reload the PostgREST schema cache through the normal Supabase owner process and confirm the two unchanged RPC signatures are visible. Do not claim this step from the repository alone.
6. Deploy the Admin changes and have the Storefront owner implement the public contract below in a separate, authorized Storefront change. Use only an authorized staging environment for integration checks; this task created no production test records and made no supplier purchases.

## 6. Exact Storefront contract

The Storefront team should read only the required public columns from `public.products` (plus ordinary catalogue fields such as `active`, `stock_quantity`, and `price_ngn` when needed):

```text
fulfilment_type
preorder_enabled
preorder_delivery_min_days
preorder_delivery_max_days
preorder_message
```

`is_preorder` may be read as the generated equivalent of `fulfilment_type = 'pre_order'`, but the mode column remains authoritative.

A new pre-order purchase is allowed only when all of these are true:

```text
fulfilment_type = 'pre_order'
preorder_enabled = true
active = true
```

For `in_stock`, or for a paused pre-order, do not accept a new pre-order; hide the buy action or show the saved pause state. Do not infer preorder status from stock, price, age, or supplier data.

For an active pre-order, show the whole-number window (`preorder_delivery_min_days` through `preorder_delivery_max_days`) and the saved `preorder_message` verbatim when non-empty. If the message is empty, show the window itself. Require a separate, unchecked customer acknowledgement before payment; do not bundle it into terms and conditions. At purchase, the existing capture trigger snapshots the fulfilment type, window, message, and private economics for the order. Later product edits must not change that snapshot.

A public preorder subset has this shape and nothing private:

```json
{
  "fulfilment_type": "pre_order",
  "preorder_enabled": true,
  "preorder_delivery_min_days": 14,
  "preorder_delivery_max_days": 25,
  "preorder_message": "This product ships from overseas."
}
```

Never select or join `nextvo_admin_product_details`, `nextvo_admin_product_economics`, or the Admin `/api/preorders` endpoints for a customer response. Never expose `preorder_supplier_cost_ngn`, `preorder_supplier_shipping_cost_ngn`, total supplier cost, estimated profit, supplier reference details, or order fulfilment economics. Do not widen RLS on private fulfilment tables to `anon` to implement customer tracking.

## 7. Inspection and delivery record

Inspected repository areas include the unified product editor and importer, product handoff, save helper, database types, preorder management/API routes, preorder migrations, SQL tests, and preorder/Storefront documentation. The whole repository was searched for the requested field names, RPC names, legacy aliases, and private-cost names.

Modified implementation files:

- `src/app/(admin)/products/[id]/page.tsx`
- `src/app/(admin)/import/page.tsx`
- `src/app/api/preorders/route.ts`
- `src/lib/product-save.ts`
- `src/lib/product-handoff.ts`

Created implementation/test/documentation files:

- `supabase/migrations/20261228120000_nextvo_preorder_storefront_contract.sql`
- `tests/preorder-contract.test.ts`
- `docs/preorder-admin-integration.md`

Updated regression specifications include `tests/product-save.test.ts`, `tests/product-handoff.test.ts`, `tests/preorder-management.test.ts`, `tests/preorder-contract.test.ts`, and the preorder/product-save SQL test files. The SQL files were inspected and statically checked only; the SQL harness was deliberately not run. Non-SQL verification covers the camelCase mapping, unrounded handoff values, malformed-input rejection, notice preview, fail-closed editor loads, and unchanged RPC usage.

Remaining owner actions are the manual migration/review steps above, PostgREST cache refresh, Storefront implementation, and real Admin/Storefront verification. No live integration or migration success is claimed.
