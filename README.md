# NEXTVO Admin

A standalone, mobile-first, installable PWA for managing the NEXTVO catalogue. It is a separate Next.js application and repository, connected to the existing storefront Supabase project. It does not create a second catalogue or seed demo data.

## Getting started in five minutes

> **Prerequisite:** this app is useless until the Admin SQL exists in the target Supabase project. The importer endpoints fail closed and product saving stays disabled until `supabase/admin-setup.sql` has been reviewed and applied. If a screen says "Apply the Admin SQL setup", that is what it means — see [Review before applying Supabase SQL](#review-before-applying-supabase-sql).

```bash
git clone https://github.com/AKIRA14-sys/nextvo-admin.git
cd nextvo-admin
nvm use                 # Node 22.19.0 or later (see .nvmrc)
npm ci
cp .env.example .env.local   # fill in the Supabase URL and publishable/anon key
npm run dev             # http://localhost:3000
```

Before opening the app you also need one Auth user whose trusted `app_metadata` makes them
an administrator; without it you will be redirected to `/unauthorized`:

```json
{ "role": "super_admin" }
```

Then run the checks CI runs:

```bash
npm run verify   # service worker syntax, lint, typecheck, tests, build
```

Individual tasks: `npm run lint`, `npm run typecheck`, `npm test`,
`npm run format` (Prettier), `npm run build`.

Prefer a staging Supabase clone for local work: a local `.env.local` pointed at the
production project can write live catalogue data.

## What the Admin does

The app includes protected catalogue editing, publication controls, category management, product variants, stock adjustments, image upload/reordering, public-page metadata import, customer and order views, an Admin-only verified-payment ledger, estimated-profit tools and private Admin settings. It does not create fictional products, customers, orders, payments, sales or analytics.

Admin authorization is checked server-side and in Row Level Security using trusted Supabase Auth `app_metadata` claims (`role: "admin"` or `role: "super_admin"`, with the existing legacy equivalents retained). It never uses user-editable `user_metadata` as an authorization boundary. The browser uses only the project's publishable/anon key; no service-role key is used or required.

## Product editing and prices

The product editor has separate actions: **Save draft** always writes `draft`, **Publish** explicitly writes `published`, and **Save changes** preserves the selected current status. Product prices, compare-at prices and variant prices are stored as NGN. Supplier costs and their original three-letter currency code are stored only in the Admin-only details table. The importer leaves the NGN selling price blank; no currency conversion is performed.

Editing a product preserves every `products.attributes` key the editor does not render. Because the save function replaces `attributes` wholesale, the editor merges its own fields over the stored object (`mergePreservedProductAttributes`), so storefront-curated keys and typed values (arrays, measurements, numbers) survive a price-only edit. The Admin checks for duplicate slugs before saving. The storefront's existing schema migration declares `products.slug` unique, which is the final database guard for normal exact-slug collisions. The current storefront does not keep old slugs as redirects, so changing an already-shared product slug can still break the old link; a storefront-side slug-history/redirect change remains separate and unapproved.

## Importer and images

Import supports public page metadata and Product JSON-LD when available; it is not compatible with every supplier site. Extracted price/currency stays separate from the NGN selling price, and the administrator must review the result before saving or explicitly publishing. Shipping, variants, supplier options and stock are not treated as verified extraction.

The Admin importer:

- accepts small JSON requests and limits a page response to 1.5 MB;
- permits public HTTPS URLs only, rejects local/private/special-use DNS answers, pins the validated address, upgrades an HTTP redirect target to HTTPS without sending a plaintext request, revalidates every redirect, limits redirects and applies an overall timeout;
- uses a database-backed limit of 10 metadata/image requests per administrator per minute, enforced by the `nextvo_consume_import_rate_limit` RPC;
- stores a redacted supplier URL in import history (scheme, host and path only), because supplier links commonly carry affiliate or session tokens in the query string;
- streams every request body through a byte cap (`src/lib/server/bounded-body.ts`), so a chunked upload cannot be buffered past the limit; the PWA share target additionally rejects multipart bodies;
- never bypasses CAPTCHA, authentication, paywalls, anti-bot controls or source restrictions.

The database-backed limiter is fail-closed: the Admin SQL setup must be reviewed and applied before either importer endpoint will run. The image-copy action is never automatic. It requires the administrator to confirm reuse rights and source terms, fetches only supported image bytes from a public HTTPS URL, limits the image to 5 MB, checks its actual JPEG/PNG/WebP/AVIF signature, hashes the bytes to reuse duplicates, and stores it in the existing `product-images` Supabase Storage bucket. If copying is not permitted, deselect the image and use an image the business is allowed to publish. The product editor also provides manual uploads and visibly flags any externally hosted image URL; those URLs may stop working if the source changes.

The reviewed storefront migration configures the existing `product-images` bucket as public-read with a 5 MB limit and JPEG/PNG/WebP/AVIF MIME types. The Admin SQL adds narrowly scoped Storage insert/delete policies for authenticated users whose trusted `app_metadata` marks them as an Admin. Delete is needed only for the editor's temporary-upload cleanup after a failed catalogue save; there is no overwrite policy, and public/customer writes remain unavailable. Copied-image original URLs are retained only in the RLS-protected Admin details table, never in the public catalogue. Verify the actual production bucket, size/MIME settings and all existing Storage policies before applying the SQL.

## Review before applying Supabase SQL

`supabase/admin-setup.sql` is a setup script, **not evidence that any production database was changed**. It has not been run against the live Supabase project here. It creates Admin extension tables and functions, enables RLS, adjusts grants, adds missing Admin policies (including Admin-only Storage inserts/deletes), retains copied-image provenance privately, and adds the catalogue tables to Realtime when available. It contains no `DROP TABLE`, `TRUNCATE` or `DROP POLICY`; it adds policies only when that exact policy name is absent, leaving every existing policy definition intact. It still adjusts grants and must be compared with the live database before application.

The public storefront migrations were reviewed read-only for the catalogue fields, the `products.slug` unique constraint, public active-product/category reads, product-image bucket type/size settings and related catalogue tables. This is not a live schema inspection. Before applying the Admin SQL, compare every referenced table, column, constraint, grant, existing RLS policy and Storage policy with the actual Supabase project and take a backup or use a staging clone. The script also narrows table privileges rather than relying on RLS alone: catalogue tables
grant `SELECT` plus column-scoped `INSERT`/`UPDATE` and no `DELETE`, and the private Admin
tables grant only the operations the app performs (history tables are append-only). Product
deletion and the image-row replacement inside a save therefore go through `security definer`
functions (`nextvo_admin_delete_product`, `nextvo_admin_save_product`) that check
`nextvo_is_admin()` first and pin `search_path`.

PostgreSQL permissive policies are OR-combined: a pre-existing broad policy can remain effective even after this script adds a restrictive Admin policy. Test access as `anon`, an ordinary customer and an Admin before production use. No SQL or production migration was run in this task.

The SQL now also creates the private import-rate-limit table and `nextvo_consume_import_rate_limit` function, plus `nextvo_admin_set_product_status` for a transactionally consistent quick publish/unpublish. It adds private per-image source metadata to the Admin details table and an Admin-only insert policy for `product-images`. Review those additions together with the rest of the setup before applying.

### Assigning the first administrator

The administrator must already exist in Supabase Auth. In Supabase Dashboard → Authentication → Users, select that account and assign trusted **app metadata**:

```json
{ "role": "super_admin" }
```

Alternatively, after verifying the exact existing Auth UUID, run this account-specific statement in the Supabase SQL Editor:

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"super_admin"}'::jsonb
where id = 'THE_EXISTING_ADMIN_AUTH_USER_UUID';
```

Do not put this role in `user_metadata`, a profile field, client code or local storage. Sign out and back in to refresh the JWT claim. No credentials or live role changes were made here.

## Control Center

The Control Center edits what `nextvo-shop` reads live from `public.store_settings`,
`public.store_reviews` and `public.shipping_zones` in the shared database. Apply both
migrations before using it:

```
supabase/migrations/20261205100000_nextvo_control_center_settings_orders.sql
supabase/migrations/20261205100100_nextvo_control_center_reviews_zones.sql
```

| Screen              | Path                   | Manages                                                                                                                                |
| ------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Storefront settings | `/storefront-settings` | Identity + WhatsApp, Pay on Delivery and commitment fees, the First-N promo meter, Ibadan dispatch copy, trust video and return policy |
| Delivery zones      | `/shipping-zones`      | Per-state fees, free-delivery thresholds, delivery estimates, ON/OFF                                                                   |
| Customer reviews    | `/reviews`             | 50 slots, placeholder vs real buyer, stars, visibility, reset                                                                          |
| Order dispatch      | `/orders/[id]`         | Rider, 4-digit PIN, balance QR slip, packing alerts, notes                                                                             |
| Product guides      | `/products/[id]`       | What's in the box, how to use                                                                                                          |

## AI product drafting

`POST /api/products/ai-draft` and the **Draft with AI** button in the product editor
reorganise imported supplier text into the fields the catalogue actually needs. They do
not scrape: the extractor has already fetched the listing, and the handoff payload in
`src/lib/product-handoff.ts` carries `description`, `features` and `specifications`.

### Three modes

| Mode       | Input                                                     | Behaviour                                                                                                      |
| ---------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `paste`    | Text you paste, or the description already on the product | **Writes** what's in the box and how to use. May state obviously implied contents, and names every assumption. |
| `supplier` | The imported marketplace listing                          | Reorganises only what the listing says. Never infers contents.                                                 |
| `brief`    | Short facts you type                                      | Writes the listing from your notes.                                                                            |

The editor's main button is **Write the guides** (paste mode). It reads a description and
returns the two lists, plus whatever specifications the text supports. If the product
already has an imported description, leaving the box empty uses that.

Paste mode is deliberately more permissive than the others, because it answers a
different question. A listing almost never says what is in the box, yet every product has
an answer, and a customer who cannot see the contents assumes the worst. So paste mode may
state the obvious: the product itself, a charging cable when the description mentions a
rechargeable battery, a manual when it mentions settings.

**Every assumption is returned in an `assumed` array and shown to the owner** before
saving, so an invented accessory can be corrected rather than discovered by a customer.
That is the difference between the model padding the list and the model guessing at
something you now have to honour.

### What it refuses to do

The model is given the current category template's field list and the source text. It
returns a rewritten description, `how_to_use` steps and `whats_in_the_box` items **only
when the source states them**, plus specifications for allowed keys only.

A live Jumia listing for a 2.5 L blender shows why this matters: it carries no wattage,
no blade material, no speed settings and no model number. The correct output fills one of
six fields and names the other five as needing manual entry. A model asked to "fill in the
specs" would otherwise invent a plausible 350 W, and that number would end up on a
product page a customer can return.

Enforced in code, not just in the prompt:

| Rule                                                                   | Where                                                |
| ---------------------------------------------------------------------- | ---------------------------------------------------- |
| Output must satisfy a strict schema; a partial reply is rejected whole | `aiDraftSchema`, `readAiDraft`                       |
| Spec keys outside the category template are dropped, never applied     | `readAiDraft`                                        |
| Nothing is saved — the result only fills form state                    | `draftWithAi` in the editor                          |
| Empty AI answers never overwrite guides the owner typed                | `draftWithAi`                                        |
| Reasoning traces are disabled so JSON is not truncated                 | `chat_template_kwargs` in `src/lib/server/nvidia.ts` |
| The provider's response body is never relayed to the browser           | `chatCompletion`                                     |

### Configuration

```
NVIDIA_API_KEY=nvapi-...
NEXTVO_AI_BASE_URL=https://integrate.api.nvidia.com/v1
NEXTVO_AI_MODEL=nvidia/nemotron-3.5-lightning-30b-a3b
```

Only `NVIDIA_API_KEY` is required. Without it the button returns a 503 explaining what to
add; no other feature is affected. Any OpenAI-compatible provider works by changing the
base URL and model, because nothing in the route is provider-specific.

NVIDIA's free endpoints are licensed for prototyping and evaluation, not production
commerce. That is the store owner's call, not something the code can enforce, so the
two environment variables exist to make the switch a configuration change.

Requests are throttled through the existing `nextvo_consume_import_rate_limit` counter
(10 per minute per admin) rather than a new table: a drafting call costs money, and an
unguarded button is a quota leak.

### When a draft fails

Failures are classified, because the right action differs:

| Failure     | Message                      | Action                                 |
| ----------- | ---------------------------- | -------------------------------------- |
| `truncated` | "cut off before it finished" | Retry, or paste a shorter description  |
| `shape`     | "returned the wrong fields"  | Provider ignored the schema; try again |
| `not_json`  | "did not return usable JSON" | Retry                                  |
| `empty`     | "returned an empty answer"   | Usually a reasoning model; retry       |

The route logs `failure`, reply length, the provider's `finish_reason` and the model name
against the request ID, so a repeat can be diagnosed without storing the reply itself —
which would copy supplier text into platform logs.

`max_tokens` is 3000. It was 1200, which is not enough for a description plus six box
items, eight steps, a dozen specifications and the assumptions list once a reasoning
trace is included. A test asserts the largest realistic good reply stays well inside it.

`enable_thinking: false` is a self-hosted NIM parameter. NVIDIA's hosted API may ignore
it, in which case the answer can arrive in `reasoning_content` with `content` empty —
both fields are now read.

### Repairing a product with no description

The button reads "Repair this product" when there is no text to read at all. It sends the
product name, brand and category so generic guides for that product type can still be
written. This is the normal case for an imported product whose listing was thin.

### Repairing "permission denied for table product_variants"

Run `supabase/migrations/20261206120000_repair_product_variant_write_access.sql`.

The editor never writes that table directly — it calls `nextvo_admin_save_product()`,
which is `SECURITY DEFINER`. A 42501 there means the _executing role_ could not write the
table, which has three possible causes: the function is not a definer function in that
database, its owner lacks the privilege, or a later script granted inconsistently.

The repair handles all three: it re-creates the function as a definer function, pins the
owner to `postgres` so it no longer depends on who ran the script, re-asserts the owner's
table privileges, and then **verifies with `has_table_privilege` that the owner can write
the table** — failing the transaction instead of leaving the editor broken. It grants
nothing to `anon` and is safe to re-run.

The file ends with the verification queries to run afterwards, and what to send back if
the error persists.

### Known limitation

Category selection is what makes both modes precise: the model is told which field keys
are allowed, so without a category there is no field list and only the description and
guides get written. `templateForSubcategory` also returns an empty list for a slug that
does not exist — silently, with no error — so a category that is not in
`CATEGORY_SUBCATEGORY_SLUGS` looks identical to a listing with nothing in it.

### Write model

`store_settings`, `store_reviews` and `shipping_zones` are `SELECT`-only for `anon` and
`authenticated`, exactly as the storefront migration defines them. Every admin write goes
through a `security definer` function that checks `public.nextvo_is_admin()` from the
`app_metadata` claim before touching a row:

- `nextvo_admin_update_store_settings(jsonb)` — an allowlist of writable keys, so the
  function cannot be repurposed into a generic column writer.
- `nextvo_admin_save_review`, `nextvo_admin_reset_review`, `nextvo_admin_list_reviews`
- `nextvo_admin_save_shipping_zone`, `nextvo_admin_toggle_shipping_zone`,
  `nextvo_admin_list_shipping_zones`
- `nextvo_admin_order_detail`, `nextvo_admin_dispatch_order`,
  `nextvo_admin_ensure_balance_token`

No migration in this repo grants `INSERT`, `UPDATE` or `DELETE` on those tables to
`authenticated`, and none grants anything to `anon` beyond `SELECT`. `tests/control-center-sql.test.ts`
fails the build if that changes.

### Two bugs this fixed in the existing Admin

1. **Orders were unreadable.** The storefront runs `revoke all on public.orders from
authenticated` and nothing granted it back, so the Orders, Dashboard and Analytics
   screens failed on a permission error that blamed RLS policies. The migration grants a
   column-scoped `SELECT` plus an admin-only RLS policy — both are required, because a
   grant alone is filtered away by RLS.
2. **The Admin selected columns that do not exist.** It read `orders.city` and
   `orders.state_region`; the real columns are `delivery_city` and `delivery_state`
   (`city`/`state_region` belong to customer addresses). This was a hard 42703 error on
   every orders query.

### Behaviour worth knowing

- **Promo meter** reads `get_confirmed_order_count()`, the same RPC checkout uses, so the
  Admin can never show a different count from the one that stops the promo.
- **Review honesty.** A slot switched to "Real buyer review" refuses to save while its
  name or body still begins with `[`. Reset restores the storefront's own placeholder
  wording. No migration in this repo invents a customer name or testimonial.
- **Rider slip.** The QR encodes
  `${STOREFRONT_URL}/pay-balance/<token>?rider=1`; the customer link is the same URL
  without `?rider=1`. Tokens are validated against `pod_[0-9a-f]{32}` before being placed
  in a URL, so a malformed token cannot produce a dead QR code at a customer's door.
- **Dispatch** refuses to mark an order shipped without a rider name, and the PIN must be
  four digits. It writes only rider, PIN and status — never prices or payment state.
- **Packing alerts** derive from the promo flags on the order itself, so a gift or a
  balance to collect is impossible to miss.
- All money is Naira. Product guides merge into `attributes` without dropping other keys.

## Payments, notifications and scheduled jobs

Four of these need server-only environment variables (see `.env.example`). Without them the
feature degrades visibly and never fails open.

### Verified payments

`POST /api/payments/paystack` and `POST /api/payments/flutterwave` are the only writers of
`nextvo_verified_payments`. The storefront's `orders.payment_status` remains a
customer-reportable field and is never treated as proof of payment.

- The signature is verified over the **raw** request bytes (HMAC-SHA256 for Paystack, the
  shared secret hash for Flutterwave). Re-serialising the JSON would invalidate every real
  callback, so the body is read as bytes and parsed afterwards.
- The route **fails closed**: with `PAYSTACK_SECRET_KEY` or `FLUTTERWAVE_SECRET_HASH` unset
  it returns 503 and records nothing. An unset secret must never mean "accept anything".
- Events are idempotent on `(provider, event_id)` in `nextvo_payment_events`. Providers
  retry for hours; a retry must not double-count revenue.
- A successful payment moves the order to `confirmed` but never walks a `shipped`,
  `delivered` or `cancelled` order backwards.
- When the paid amount differs from the order total, the payment is still recorded but the
  order is **not** advanced, and the mismatch is logged for a human. A part payment is not
  a full payment.
- This is the one place the service-role key is used, because the caller is a payment
  provider rather than a signed-in admin. See `src/lib/supabase/admin.ts`.

### WhatsApp updates

`POST /api/notify/order` sends a fulfilment update for one order, called from the orders
page. The client sends only an order id and a template name; the recipient and the message
body are built on the server from a re-read of the order, so the endpoint cannot be used as
an open messaging relay. The template must also match the order's actual status, so a stale
tab cannot tell a customer something shipped when it is still confirmed. Rate limited to 20
messages per minute per admin.

`WHATSAPP_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` are required; with either missing the route
returns `skipped` and says so, and no notification row is written. Phone numbers are
normalised to E.164 and masked in logs.

### Low-stock digest

`GET /api/cron/low-stock` runs daily at 06:00 (`vercel.json`) and messages
`LOW_STOCK_ALERT_PHONE` with everything at or below the threshold that the Dashboard and
Inventory already read, so the digest can never disagree with the screens. Vercel sends
`Authorization: Bearer $CRON_SECRET`; an unset secret makes the route refuse to run rather
than run unauthenticated.

### Margin watch, bulk actions, audit and CRM

- **Margin watch** (`/margin`) lists products already in the catalogue sorted by worst
  margin. Supplier cost is a saved reference price, not a live quote; foreign currencies
  need an exchange rate that you enter. A missing rate is reported as **Unknown** and is
  never treated as zero cost, which would otherwise label a loss-making product as healthy.
  Rates live in `localStorage` because they are an operating assumption, not store data.
- **Bulk actions** on `/products` (price change, set stock, publish/unpublish) are one RPC
  each rather than N updates, and each writes `nextvo_inventory_history` and
  `nextvo_product_audit` rows. Price rounding matches `applyPercentChange()`; a cheap item
  smaller than the rounding step keeps its real value instead of collapsing to ₦1.
- **Price and status audit** in `nextvo_product_audit` fills a real gap: stock changes were
  already recorded but "who changed this price, when, from what" had no answer. The table is
  append-only and readable by admins only.
- **CRM notes and follow-ups** are columns on `orders` (`admin_note`, `follow_up_at`) rather
  than a second table, so the note loads with the order and cannot drift. `datetime-local`
  values are interpreted as local wall-clock time — reading them as UTC would shift every
  reminder by the operator's offset, an hour in Lagos.

## Database types

Row shapes for the shared tables live in `src/types/database.ts` and are used by the
Orders, Dashboard and Payments views (previously each declared its own drifting copy). The
file is hand-maintained from the reviewed schema; regenerate it from a real project when
convenient:

```bash
npx supabase gen types typescript --project-id <project-ref> --schema public > src/types/database.ts
```

## Vercel and Node configuration

Create a **separate Vercel project** for `AKIRA14-sys/nextvo-admin`, with the repository root as the project root. Set these variables on that Admin Vercel project:

| Variable                               | Required            | Value or purpose                                                                                                              |
| -------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`             | Yes                 | Existing project URL: `https://eagalzikryikfibqcpsr.supabase.co`                                                              |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Yes, preferred      | Existing project's publishable key. If only the legacy anon key is available, use the alternative below instead.              |
| `SUPABASE_SERVICE_ROLE_KEY`            | Yes for video files | Server-only key for private video upload, Admin preview/cleanup and guarded public playback. Never use a `NEXT_PUBLIC_` name. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY`        | Alternative         | Legacy anon key only when the project does not provide a publishable key; do not set both unless intentionally configured.    |
| `NEXT_PUBLIC_STOREFRONT_URL`           | Yes for share links | Real customer-facing storefront origin, with no trailing slash.                                                               |
| `NEXT_PUBLIC_STORE_NAME`               | Optional            | Defaults to `NEXTVO`.                                                                                                         |
| `NEXT_PUBLIC_STORE_CURRENCY`           | Optional            | Defaults to `NGN`; the product editor itself stores prices in NGN.                                                            |
| `NEXT_PUBLIC_SITE_URL`                 | Optional            | Admin origin; current auth redirects use the active Admin origin.                                                             |

`SUPABASE_SERVICE_ROLE_KEY` is a server-only secret required for private demonstration-video upload, Admin preview/cleanup and guarded public playback. Keep it out of browser variables, GitHub and local storage; without it those video routes return a configuration error rather than exposing a private file. The publishable/anon key remains the only Supabase key used by the browser.

Use **Node.js 22.19.0 or later**. `package.json` declares `>=22.19.0` as a floor, not a ceiling, so Node 24 LTS works too; `.nvmrc` pins 22.23.4 for local development. CI verifies both 22.19.0 (the minimum) and 24.x. The locked `undici` dependency requires the minimum, and `npm run build` re-checks it from `engines` in `package.json` rather than from a hardcoded major version. In Vercel, open the existing Admin project → **Settings → Build and Deployment → Node.js Version** and choose a supported 22.x or newer line, then run a new production deployment and verify the build/runtime version. Vercel settings and production deployment have not been changed or verified from this environment.

## Storefront synchronization, SEO and URL limits

The Admin writes catalogue changes directly to the shared Supabase tables. The read-only review of the current storefront source found that its public product query filters on `products.active = true`, while the sitemap is dynamic. Its product/category data helpers use request-scoped React memoization and no explicit persistent Next.js data cache was found. That is consistent with changed data appearing on the next server request without a new Vercel deployment, but no live storefront request or deployed CDN/browser cache test was possible. Realtime alone is not relied on to invalidate a server-rendered cache.

The storefront source was not changed. Its existing SEO controls include a dynamic sitemap, an environment-gated `robots.ts`, and public Product JSON-LD. The reviewed product route currently lacks a product canonical URL, the category route lacks canonical metadata, and sitemap product dates use `created_at`; these need a separate storefront patch to add current canonicals/metadata and use `updated_at`. Keep public indexing disabled until the real production domain is configured and verified. The Admin PWA itself has `noindex`/`nofollow` metadata and authenticated responses are marked `private, no-store`.

Analytics totals are computed in Postgres (`nextvo_admin_order_totals`, `nextvo_admin_verified_revenue`, `nextvo_admin_verified_payment_count`) rather than by summing a capped page of rows in the browser, which previously undercounted revenue past 1,000 ledger entries.

The existing storefront does not use Admin settings. The Admin settings page labels every stored value as Admin-only; they do not change customer-facing store availability, announcement, shipping, contact or currency behavior. The exception is the low-stock threshold, which the Dashboard and Inventory views now read instead of a hardcoded 5. Connecting those settings requires a separate secure storefront implementation that exposes only public-safe values.

The storefront has not completed live checkout/payment integration. Orders are existing records with fulfillment views, not proof of new customer transactions; payment status is not verified from client input. Payments/revenue remain read-only and empty until a separately authorized server-side payment-provider webhook verifies signatures, handles idempotency/refunds and writes the verified ledger. Fulfillment and order creation must also be connected to the future checkout flow.

## PWA and privacy

The manifest, app icons and offline fallback are included. The service worker caches only the offline page, icons and fingerprinted Next static assets; Admin pages, API responses, customer data and auth tokens are network-only. Offline mode does not claim to support private Admin operations. Cache cleanup is limited to cache names owned by this PWA, and an available PWA update can be applied through an explicit reload prompt.

Install from HTTPS Chrome on Android via **Install app** or **Add to Home screen**. The project has responsive mobile layouts, but installation, keyboard behavior and image upload have not been tested on a physical Android device in this environment.

## Automated checks

Run:

```bash
npm ci
npm test
npm run lint
npm run typecheck
npm run build
```

GitHub Actions (`.github/workflows/ci.yml`) runs service-worker syntax, lint, typecheck, Prettier format check, the test suite and the production build on pushes and pull requests to `main`, for both Node 22.19.0 and 24.x. The same checks are available locally as `npm run verify`.

Unit tests cover trusted-role checks, save-status behavior, supplier currency separation, attribute preservation across an edit, supported image signatures, DNS-pinned SSRF filters, unsafe redirects, response-size bounds, bounded request bodies, Admin route protection, handoff payloads, storage-key extraction and money formatting. Live RLS, Storage, product-write, storefront-visibility and device-installation checks require the real Supabase configuration and an appropriate staging/deployment environment; they are not claimed as tested here.
