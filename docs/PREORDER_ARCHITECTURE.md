# Pre-Order System — architecture report (before Part 2)

**Status: findings, not claims of deployment.** Nothing in this document has been
applied to any Supabase project. The historical harness results below refer to earlier
migrations run only by the local test harness (`tests/sql/harness.ts`: PGlite, real
Postgres compiled to WASM). The new `20261228120000_nextvo_preorder_storefront_contract.sql`
file is file-only and was not executed by this session; no SQL harness, migration
application, or live verification is claimed for the current remediation.

This is the report the brief required before Part 2 was written: what the repository
actually is, what Part 1 changed, which existing parts Part 2 reuses, and the checks that
were run.

---

## 1. Discovered architecture

### Application

- **Next.js 15.5 (App Router) admin PWA**, TypeScript, ESLint + Prettier, tests on
  `node --test` with `tsx`. `npm run verify` = `check:sw && format:check && lint &&
typecheck && test && build`.
- **Two identities, one boundary.** Browser sessions authenticate through Supabase Auth
  and are checked with `isAuthorizedAdmin(user)` inside each route; server-side crons
  authenticate with `Authorization: Bearer $CRON_SECRET` and then use
  `getSupabaseAdminClient()` (service role) — the only place a service-role key exists,
  and never in a payload the browser can see.
- **Navigation and routing are data-driven**: `src/lib/admin-nav.ts` lists the sidebar;
  `src/middleware.ts` `PROTECTED_PATHS` guards the routes. A new page needs both, and
  two tests pin those lists exactly.
- **Design is preserved by convention**: pages are `page-heading` + `card` + `toolbar` +
  `data-table` blocks with shared CSS classes; money renders `₦x` or `—`; nothing is
  restyled for a feature.

### Data (the parts pre-orders attach to)

- **Base commerce tables are external**: `products`, `orders`, `order_items`,
  `categories`, `product_variants` are created and granted by the storefront-side schema;
  this repo's `tests/sql/storefront-stub.sql` mirrors the columns the admin SQL reads.
  `grant select on public.products to authenticated` is **table-level** (repair
  migration `20261206120000`, L170), so columns added later are readable without a new
  grant — the reason Part 1 could add fulfilment columns without touching grants.
- **Payment truth is `nextvo_verified_payments`**, written only by the signed webhook
  path (`src/lib/server/payment-webhook.ts`), with an admin SELECT grant already present
  (`supabase/admin-setup.sql` L155–159). `orders.payment_status` is client-informed and
  is never used as evidence anywhere in this repo.
- **Settings** live in `nextvo_store_settings` (`key`, `value` jsonb). The low-stock
  threshold reads them through `src/lib/store-settings.ts`; the pre-order threshold
  follows the same pattern under the key `preorder`.
- **Notification infrastructure already exists** (Zenitsu brief):
  `nextvo_notification_rules` (per-kind quiet hours, gap, daily cap, enabled) and
  `nextvo_notification_log` (with `schedule_kind`, `dedup_key`, `lagos_day`, `order_id`,
  `channel`), governed by two SECURITY DEFINER functions — `nextvo_notification_gate`
  (disabled → dedup → quiet hours → day cap → min gap, fails closed) and
  `nextvo_notification_record` (outcomes only; suppressions are logged by the gate).
  The typed door is `src/lib/server/zenitsu/notifications.ts`; the send primitive is
  `src/lib/server/whatsapp.ts` (`readWhatsAppConfig` returns null when unconfigured, so
  every sender degrades honestly). Cron pattern: bearer check → admin client → read →
  gate → send → record, registered in `vercel.json`.
- **Product importer → editor handoff** exists: the importer pushes
  `/products/new?handoff=1`, parsed by `src/lib/product-handoff.ts`, re-validated in the
  editor. That is the transport the pre-order panel rides.
- **Test harness**: `tests/sql/harness.ts` boots PGlite, applies the shim, the
  storefront stub, `admin-setup.sql`, then every migration sorted; exposes `raw`
  (owner, bypasses RLS) and `as(role, userId, sql, params, claims)` which sets the JWT
  claims `nextvo_is_admin()` reads. `ADMIN_CLAIMS = { is_admin: "true" }`.

### Security posture inherited (and kept)

- RLS on every table this work touches; anon has no grants on fulfilment, economics,
  rules or transitions.
- SECURITY DEFINER writers take the admin check **inside** the function
  (`nextvo_is_admin()`), so a missing route guard cannot open a hole.
- Append-only history: `nextvo_order_fulfilment_events` has no UPDATE/DELETE grant to
  anyone; tests assert the rejection.
- Nothing trusts a browser-supplied cost, profit, status or payment claim: costs come
  from the product save path, payment from the ledger, status from the transition matrix.

---

## 2. What Part 1 changed (the DB foundation)

Migration `20261217100000_nextvo_preorder_foundation.sql` (+ `down/`):

| Change                      | Detail                                                                                                                                                                                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `products.fulfilment_type`  | `in_stock` (default) \| `pre_order`, CHECK. **Existing rows stay `in_stock`** — nothing auto-becomes a pre-order.                                                                                                                                                                              |
| `products.preorder_enabled` | default false; owner's pause switch.                                                                                                                                                                                                                                                           |
| Delivery window             | `preorder_delivery_min_days` (default 14), `preorder_delivery_max_days` (default 25); active pre-orders require whole-number `1 ≤ min ≤ max`. Dormant in-stock values are preserved. See `20261228120000_nextvo_preorder_storefront_contract.sql`.                                             |
| `products.preorder_message` | owner-editable text, default `''`.                                                                                                                                                                                                                                                             |
| `products.is_preorder`      | generated column = `fulfilment_type = 'pre_order'` (no redundant flag to drift).                                                                                                                                                                                                               |
| Costs                       | `nextvo_admin_product_details` gains `preorder_supplier_cost_ngn`, `preorder_supplier_shipping_cost_ngn` (CHECK ≥ 0) and generated `preorder_total_supplier_cost_ngn = coalesce(cost,0) + coalesce(shipping,0)`. **`supplier_cost` alone is not duplicated anywhere.**                         |
| Profit                      | `nextvo_admin_product_economics` view (security_invoker, admin-only) computes `estimated_profit_ngn = price − total` — estimated **gross**, labelled as such everywhere it appears.                                                                                                            |
| Status vocabulary           | `nextvo_preorder_statuses`: the 12 statuses with human labels, `is_terminal`, `needs_confirmation`; admin-select RLS; no writes from any session.                                                                                                                                              |
| Per-order snapshot          | `nextvo_order_item_fulfilment` (PK `order_item_id`): type at purchase, supplier/selling/profit snapshots, window, message, supplier order status, both tracking numbers + URLs, estimated/actual dates, `last_verified_tracking_update`, `last_transit_update_sent_at`. Admin-select RLS only. |
| History                     | `nextvo_order_fulfilment_events`: append-only, `actor_kind` ∈ admin/system/zenitsu/storefront, no UPDATE/DELETE grants.                                                                                                                                                                        |

**Not created on purpose**: no duplicate order table, no second product table, no
"preorder profit" column beside the existing economics, no stock flag that pretends a
pre-order is inventory.

## 3. What Part 2 added (capture, config, inventory)

Migration `20261217110000_nextvo_preorder_capture.sql` (+ `down/`):

- **Capture trigger** on `order_items`: a `pre_order` product's line snapshots type,
  costs (NULL only when both inputs are NULL), profit (only when cost is known), window
  and message, `status = NULL`. In-stock lines get no row — mixed orders stay honest.
- **Confirm trigger** on `nextvo_verified_payments`: a `verified` row with an `order_id`
  sets every still-null fulfilment status for that order to `preorder_confirmed` and
  appends `payment_confirmed` + `preorder_confirmed` events (`actor_kind='system'`).
  This is the only path from "paid" to "confirmed" that does not go through the admin
  function.
- **Relaxed CHECK**: `fulfilment_type <> 'in_stock' OR status IS NULL` — an in-stock
  line may never wear a pre-order status; a pre-order line may legitimately be NULL
  (awaiting payment).
- `nextvo_admin_save_product_preorder(uuid, jsonb)` — omitted key ⇒ preserve current
  value (the bug that was caught before shipping: a toggle must not wipe the config);
  validates mode, active-preorder window (`min ≥ 1`, `max ≥ min`), costs ≥ 0, message
  ≤ 1000; writes a `preorder_config` audit breadcrumb. The file-only
  `20261228120000_nextvo_preorder_storefront_contract.sql` migration preserves dormant
  in-stock values and forces the accepting switch off for in-stock writes; it has not
  been applied by this session.
- `nextvo_admin_convert_preorder_to_stock(uuid, integer)` — admin gate, quantity
  1–1,000,000, requires `pre_order` mode, writes inventory history + audit, **never
  touches placed orders**.
- `nextvo_preorder_product_counts` view (security_invoker): `confirmed_paid_preorders`
  (excludes cancelled/refunded), `awaiting_payment` (status IS NULL), per-state counts.
- Settings seed: `preorder { "sales_threshold": 5 }` ON CONFLICT DO NOTHING.

App side: importer checkbox + panel, editor handoff, `src/lib/preorder.ts` (pure domain:
threshold clamps, `totalSupplierCost` absent-vs-invalid, `estimatedGrossProfit` null when
either side unknown, `thresholdState`, `validateStockConversion`), `GET/POST
/api/preorders`, `/preorders` management page, nav + middleware entries.

## 4. APIs and components Part 2 reuses (and Part 3/4 kept reusing)

| Existing part                                                                          | Reused for                                                                                            |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `nextvo_admin_save_product` + preserve-omitted-fields                                  | The pre-order save function follows the same contract.                                                |
| `product-handoff.ts` / `?handoff=1`                                                    | Importer → editor transport for the panel values.                                                     |
| `store-settings.ts` pattern                                                            | Threshold (`sales_threshold`) and later `not_ordered_days` in the same `preorder` key.                |
| `isAuthorizedAdmin` + `getSupabaseServerClient`                                        | Every new route's gate.                                                                               |
| `nextvo_notification_gate` / `nextvo_notification_record` + `zenitsu/notifications.ts` | Part 4's delivery path (order link added by Part 4's migration, signatures kept backward-compatible). |
| `whatsapp.ts` (`readWhatsAppConfig`, `sendWhatsAppMessage`)                            | The only provider; unconfigured ⇒ `skipped`, never `sent`.                                            |
| Cron pattern (`low-stock`) + `vercel.json`                                             | `preorder-transit` and `preorder-admin` crons.                                                        |
| `nextvo_admin_order_for_notification` RPC style                                        | The Part 4 order reads re-check admin the same way.                                                   |
| Zenitsu `ToolName` / `TOOL_DEFINITIONS` / dispatch / `CHAT_TOOLS` / `BRIEFING_TOOLS`   | The four read-only pre-order tools and their briefing slot.                                           |
| `admin-nav.ts` + `PROTECTED_PATHS`                                                     | `/preorders` and `/preorders/orders`.                                                                 |

## 5. Historical checks run before Part 2 (not current-remediation verification)

- **Harness applies all migrations** — `db-preorder.test.ts` (16 cases) proved the
  foundation against real Postgres: defaults keep existing products in-stock, window and
  cost CHECKs fire, snapshots survive product edits, RLS hides costs/profit from anon,
  events cannot be rewritten.
- **Full suite at that point: 1134/1134**, `tsc --noEmit` clean, `lint` clean,
  `format:check` clean.
- **Known honest limitation, stated rather than hidden**: the storefront stub enables
  RLS on `products` with no policy, so an admin reading products _through RLS_ gets zero
  rows in the harness even though the production screen works. Cases that need product
  rows run as the database owner (`h.raw`), exactly as the pre-existing product tests
  do; access-control cases assert denial instead.
- **Never claimed**: no migration was applied to any Supabase project at any point; no
  production deploy; no real customer message, refund or supplier purchase.

## 6. Files introduced by Parts 1–2 (for the record)

Migrations: `20261217100000_nextvo_preorder_foundation.sql`,
`20261217110000_nextvo_preorder_capture.sql` (+ `down/` each).
Tests: `tests/sql/db-preorder.test.ts`, `tests/sql/db-preorder-capture.test.ts`,
`tests/preorder-management.test.ts`.
App: `src/lib/preorder.ts`, `src/lib/product-handoff.ts` (extended),
`src/app/api/preorders/route.ts`, `src/app/(admin)/preorders/page.tsx`,
`src/app/(admin)/import/page.tsx` (checkbox + panel),
`src/app/(admin)/products/[id]/page.tsx` (pre-order card),
`src/lib/admin-nav.ts`, `src/middleware.ts`.
