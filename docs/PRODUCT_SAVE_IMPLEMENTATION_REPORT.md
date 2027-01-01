# Admin product-save implementation report

**Branch:** `arena/4b541220-nextvo-admin`

**Scope:** Admin product creation/editing, including pre-order fulfilment, images, variants, audit, retries and slug/publishing safeguards.

**Current remediation boundary:** the sections below include historical owner-provided and PR evidence. The current preorder remediation has its own verification results in §11; no SQL harness, migration application, deployment, or live Storefront verification was performed for that remediation.

**Status vocabulary used below:** **done** = implemented and locally tested on this branch; **not performed** = deliberately not run, with the reason; **blocked** = an external dependency prevents completion; **owner action** = the owner must apply or verify something; **files only** = written to the repository but not executed against Supabase; **out of scope** = intentionally not changed.

## 1. Inspection and evidence boundary — done

Inspected the Admin editor, `src/lib/product-save.ts`, shared database types, `supabase/admin-setup.sql`, the product/preorder migrations, the SQL harness and the read-only storefront clone. The storefront clone was inspected at `40b310f`; no storefront file was changed.

Repository inspection was performed locally. The owner subsequently supplied verified live Supabase evidence for project `Nextvo` (reference `eagalzikryikfibqcpsr`): migration version `20261227215457`, name `nextvo_product_save_transaction_repair`, the combined RPC and audit relation, and a PostgreSQL execution log timestamped `2026-12-27T21:54:57.552Z`. This session did not independently connect to Supabase; those live facts are recorded as owner-provided evidence. No existing catalogue product was edited, deleted, renamed or unpublished. The three gaming-headset records used by the preservation test are isolated local fixtures, not live records.

## 2. Schema confirmation and migration alignment — done

Repository evidence confirmed the Admin-side objects needed by the repair:

- `supabase/admin-setup.sql` defines the four-argument `nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb)` contract and the canonical `nextvo_product_audit` shape.
- `20261217100000_nextvo_preorder_foundation.sql` defines `products.fulfilment_type`, `preorder_enabled`, `preorder_delivery_min_days`, `preorder_delivery_max_days`, `preorder_message`, and the private `nextvo_admin_product_details.preorder_supplier_cost_ngn` and `.preorder_supplier_shipping_cost_ngn` columns.
- `20261217110000_nextvo_preorder_capture.sql` defines the existing guarded preorder writer and its audit breadcrumb.
- Read-only storefront migration `002_create_products.sql` declares the single-column unique `products.slug` constraint. The local storefront stub now mirrors that constraint.

The repository migration is now `supabase/migrations/20261227215457_nextvo_product_save_transaction_repair.sql`, matching the owner-verified live migration version and name. PR #39 was merged into `main` at merge commit `5f2a9fd72f158db559047c56b652fd1710b6d453`. The owner-provided PostgreSQL execution-log evidence verifies the applied SQL body; its SHA-256 is `D600F437099DC0D9625393EA1C10694C20170C0445E0ABB603C6F47CC43AEF01`. Removing only the repository file's terminal LF produces that exact hash, with every SQL statement preserved.

The migration checks for missing required objects and stops instead of inventing a fallback schema. It creates only the verified audit table when absent and refuses to adopt a differently shaped existing audit table. No down migration is supplied because removing audit history could be destructive. The SQL header's historical “file-only / not applied” comment predates the live execution and is intentionally preserved unchanged to retain the verified body hash; it does not describe the current migration status. **No migration needs to be run again.**

## 3. Atomic create/update path — done locally; live RPC existence owner-verified

The editor now makes one call to `nextvo_admin_save_product_with_preorder`, rather than issuing a product request followed by a separate preorder request.

The timestamped migration defines that wrapper as a `SECURITY DEFINER` function which calls the existing four-argument product writer and the existing preorder writer inside one database statement. There is deliberately no exception handler that could hide a secondary failure. A rejected product, image, variant, preorder or audit write therefore rolls back the whole save. The editor no longer calls either legacy RPC, so the browser's old product-then-preorder workflow is replaced; the wrapper reuses those verified writers rather than adding a competing database implementation.

## 4. Stable identity, retries and concurrency review — done locally; live concurrency not performed

A new editor save retains one browser-generated UUID in `savedProductIdRef`. Only that new-product path sends `create_if_missing=true`. The supplied UUID is inserted directly when missing; a committed sequential retry with the same UUID updates the same row. Existing-product edits use the route ID and omit the create flag, so they cannot become inserts merely because a request is retried.

The migration also takes a transaction-scoped advisory lock for a supplied client UUID before checking the existing row, while the existing primary key remains the final uniqueness guard. A lost RPC response is marked uncertain instead of being reported as either success or rollback; the retained ID, form and uploaded image state are kept for a safe retry.

A genuine simultaneous same-ID test was **not performed** with PGlite: its queries are serialized, and an isolated two-instance experiment did not provide a reliable shared live database. The sequential retry/rollback tests run locally through the PGlite SQL harness; production cross-connection concurrency remains **owner action** for live verification.

## 5. Preorder, in-stock and cost semantics — done locally

The payload uses the repository names, not derived or duplicate columns:

- `fulfilment_type`
- `preorder_enabled`
- `preorder_delivery_min_days` and `preorder_delivery_max_days`
- `preorder_message`
- `nextvo_admin_product_details.preorder_supplier_cost_ngn`
- `nextvo_admin_product_details.preorder_supplier_shipping_cost_ngn`

Switching to in-stock forces the accepting switch off but preserves the saved delivery window, customer notice and private costs as dormant configuration; it does not reset them to 14/25, blank them, or clear costs. A paused preorder retains its configured window, notice and costs. Active preorder delivery days must be whole numbers in the existing integer range with minimum at least 1 and maximum greater than or equal to minimum; notices are limited to 1000 characters; costs must be non-negative finite amounts with at most two decimal places and within `numeric(12,2)`, or blank.

Omitted preorder fields preserve their current values; an explicitly supplied null/blank active delivery window is rejected rather than treated as omitted. The file-only `20261228120000_nextvo_preorder_storefront_contract.sql` migration also makes an in-stock writer ignore dormant replacement values before casting, including malformed values in an older full payload. An explicit JSON `null` can clear a cost only on an active preorder update; numeric zero remains a known cost, and supplied costs are not silently rounded. The editor reuses the shared `totalSupplierCost` and `estimatedGrossProfit` rules so invalid or unknown values do not become a misleading `NaN` or profit claim. Existing order snapshots are not rewritten by a product mode switch. The new migration has not been applied or executed by this session.

## 6. Images, gallery, variants and form state — done locally

Image normalization prefers permanent `uploadedUrl`/`cardUploadedUrl` values, preserves existing HTTPS gallery URLs and rejects blob URLs or selected files whose uploads have not finished. A 409 upload retry reuses an existing Storage object only when its downloaded bytes match the selected file; a different object at the same stable path is rejected rather than silently attached.

The existing gallery replacement behavior and variant identity behavior are retained. Supplied variant IDs are updated in place, omitted variants are marked inactive, and image/gallery rows are written through the definer save function. Failed saves retain the product form, selected files, upload paths and background choices; successful saves normalize the form to permanent image URLs. The editor also requires the loaded product identity to match the route ID, preventing stale form state from being saved against another product during navigation.

## 7. Slugs and publishing compatibility — done locally; storefront preorder contract blocked

Product-specific generation normalizes new/draft slugs and caps them at 120 characters without changing the shared taxonomy `slugify` behavior. The editor checks duplicates before saving, and the database retains the unique-slug constraint as the final guard. Invalid manually supplied new/draft slugs fail clearly instead of being silently rewritten.

A currently published product keeps its existing slug: the input is read-only and the database rejects a slug change, including a legacy published value. Share/QR previews use the actual form slug rather than normalizing it into a different URL. Draft/publish actions still set `products.active` from the explicit publishing action.

The Admin save tests cover draft creation, publication, image visibility and the absence of a second publication event. However, the read-only storefront preorder contract is **blocked**: storefront `014_preorder_storefront_adapter.sql` uses uppercase `PRE_ORDER`/`IN_STOCK`, `pre_order_enabled`, `pre_order_estimate_*`, and `pre_order_message`, while the confirmed Admin schema uses lowercase `pre_order`/`in_stock`, `preorder_enabled`, `preorder_delivery_*`, and `preorder_message`. No duplicate Admin columns, storefront edits, or application of `014` as written were made. See `docs/STOREFRONT_CONTRACT.md` §8.10 for the reconciliation requirements.

## 8. Audit and definer privileges — done locally; live audit relation owner-verified

The migration restores only the verified audit relation when it is missing, enables RLS, grants admin read access, and does not grant browser write access. The base save records real before/after price and compare-at-price values; preorder configuration changes record the existing `preorder_config` breadcrumb without inventing price changes.

The save and preorder functions are pinned to the repository-established `postgres` definer owner. Migration checks verify the owner can read/write the required catalogue, details, inventory and audit tables; the wrapper is also owner-pinned. The editor and tests require admin claims inside the database functions, and non-admin callers are rejected before catalogue writes.

## 9. Structured failures and uncertain outcomes — done locally

`src/lib/product-save.ts` distinguishes:

- missing save functions (`PGRST202` and the relevant `42883` failure);
- the missing `nextvo_product_audit` dependency (`42P01` naming that relation);
- missing required tables and other PostgreSQL failures;
- slug and product-ID unique conflicts (`23505`);
- administrator denial separately from definer-owner/table privilege failures (`42501`);
- published-slug rejection with an explicit no-public-URL-change message.

Unknown database errors retain their safe message/details/hint for the signed-in developer. Rollback classification is limited to known SQLSTATE rejection families and `PGRST202`; arbitrary transport codes remain uncertain. The UI does not convert a failed operation into a success message or discard form/image state.

## 10. Regression coverage — done locally

Added or expanded coverage in:

- `tests/sql/db-product-save-transaction.test.ts`: in-stock and preorder creation, same-ID editing, mode switching, committed and rolled-back retries, duplicate slugs, invalid slugs, legacy published slugs, variants, gallery preservation, publication events, audit, missing-audit rollback and audit-shape recovery, owner privileges, null/zero/omitted cost semantics, and isolated three-headset preservation.
- `tests/product-save.test.ts`: slug generation/validation, camelCase preorder mapping, active-preorder validation, in-stock preservation, explicit zero versus blank costs, public-response privacy, notice preview, error mapping, rollback classification, and image normalization.
- `tests/product-handoff.test.ts` and `tests/preorder-contract.test.ts`: canonical/legacy handoff mapping, unrounded values, malformed-input handling, fail-closed editor loads, private labels, and unchanged RPC/static SQL contract checks.
- `tests/image-upload.test.ts`: byte-identical upload retry reuse versus mismatched stored content.
- `tests/product-variant-permissions.test.ts`: combined RPC use, no second preorder browser save, and definer-only variant writes.
- `tests/sql/storefront-stub.sql`: the verified unique `products.slug` constraint.

The isolated headset fixture retains prices `10000/12000/15000`, stock `1/2/3`, and gallery counts `1/2/3` when the migration is reapplied only inside that local test fixture.

## 11. Verification results — done locally, with SQL execution excluded

For the current preorder remediation:

- TypeScript `npm run typecheck`: **passed**.
- ESLint `npm run lint`: **0 errors**, one pre-existing warning in `tests/ai-gateway.test.ts` for unused `ProviderResult`.
- Formatting `npm run format:check` and service-worker syntax `npm run check:sw`: **passed**.
- Non-SQL unit tests (`node --import tsx --test tests/*.test.ts`): **1044 passed, 0 failed** across 38 suites.
- Production `npm run build`: **passed** with Next.js `15.5.29`; all 38 static pages generated.
- `git diff --check`: **passed**.
- The historical `20261227215457` migration hash remains `D600F437099DC0D9625393EA1C10694C20170C0445E0ABB603C6F47CC43AEF01` after removal of only its terminal LF; this is historical evidence, not a hash or execution result for the new `20261228120000` file.
- `npm test`: **not performed** for this remediation because the script includes `tests/sql/*.test.ts`, whose harness executes migration SQL. The new migration and SQL specifications were inspected statically only. No SQL was executed against Supabase, no migration was applied, and no catalogue products were modified.

These are local repository results, not a claim of real-browser or live-Supabase save verification. Real browser-based product create/edit/retry testing remains outstanding.

## 12. Handoff and external actions — owner action / blocked / out of scope

**Repository delivery — prerequisite:** PR #39 and PR #40 were merged into `main` historically. The current pre-order remediation is delivered as a repository-only prerequisite commit on `arena/4b541220-nextvo-admin`; no SQL harness, migration application, deployment, or live Storefront verification was performed for that remediation.

**Repository alignment:** the historical migration `20261227215457_nextvo_product_save_transaction_repair.sql` is unchanged and must remain compatible with its already applied live version. The new storefront-contract migration is `supabase/migrations/20261228120000_nextvo_preorder_storefront_contract.sql`; it is file-only, unapplied, and requires the owner’s separate reviewed deployment decision.

**Owner action:** real browser-based product create/edit/retry testing remains outstanding, including simultaneous same-ID attempts and storefront retrieval of a published product. No live catalogue records were modified for this correction.

**Blocked:** reconcile the storefront preorder column/value contract before claiming end-to-end preorder publishing/retrieval compatibility. The Admin-side atomic save is implemented and locally tested, but that external contract conflict remains.

**Out of scope:** storefront file changes, live payments, supplier purchases/refunds, customer messages, fabricated catalogue records, and any production environment or credential changes.
