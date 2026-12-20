# Pre-Order System — final delivery report (Parts 1–4)

**Scope**: the four-part pre-order brief, worked to completion in this repository:
audit → migrate → implement → test → report.

**Headline status**: all four parts are implemented, tested and pushed to
`arena/4b541220-nextvo-admin` (commits `0319de4` → `d8e2c39` → `b92e68d`, absorbed by
PR #34). Full suite **1214/1214 passing**, `lint` 0 errors, `format:check` clean,
`tsc --noEmit` clean. **No migration has been applied to any Supabase project; nothing
has been deployed; no real customer message, refund, supplier purchase or payment was
produced during this work.** Applying the migrations is the owner's decision and the
only step that makes any of it live.

---

## 1. Files created and modified

### Created — migrations (+ `down/` each)

| File                                                                      | Part                                                                        |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `supabase/migrations/20261217100000_nextvo_preorder_foundation.sql`       | 1 — schema, vocabulary, snapshot, economics view, event log                 |
| `supabase/migrations/20261217110000_nextvo_preorder_capture.sql`          | 2 — capture + confirm triggers, guarded writers, counts view, settings seed |
| `supabase/migrations/20261217120000_nextvo_preorder_fulfilment_admin.sql` | 3 — transition matrix, status/tracking functions, history sequence          |
| `supabase/migrations/20261217130000_nextvo_preorder_notifications.sql`    | 4 — six notification rules, order-linked gate/record, not-ordered window    |

All four have `supabase/migrations/down/…down.sql` files; every down was executed in
reverse order against the harness and left no residue (functions, rules, columns and
settings keys verified gone).

### Created — application code

- **Domain/pure**: `src/lib/preorder.ts` (thresholds, cost/profit derivations, conversion
  guard, filters, search sanitising, not-ordered window), `src/lib/preorder` message
  builders in `src/lib/server/preorder-notifications.ts`.
- **APIs**: `src/app/api/preorders/route.ts` (products), `src/app/api/preorders/orders/route.ts`
  (dashboard list + writes), `src/app/api/preorders/orders/[id]/route.ts` (detail),
  `src/app/api/cron/preorder-transit/route.ts`, `src/app/api/cron/preorder-admin/route.ts`.
- **Pages**: `src/app/(admin)/preorders/page.tsx` (product management),
  `src/app/(admin)/preorders/orders/page.tsx` (dashboard),
  `src/app/(admin)/preorders/orders/[id]/page.tsx` (order detail).
- **Server**: `src/lib/server/preorder-notify.ts` (the single gated delivery path),
  `src/lib/server/zenitsu/preorder-tools.ts` (four read-only tools).

### Modified

- `src/app/(admin)/import/page.tsx` — pre-order checkbox + configuration panel.
- `src/app/(admin)/products/[id]/page.tsx` — pre-order card (window, message, costs,
  profit, pause/resume, convert-to-stock).
- `src/lib/product-handoff.ts` — `HandoffPreorder` block, malformed-block → inert.
- `src/lib/admin-nav.ts` — Pre-Orders and Pre-Order Orders entries.
- `src/middleware.ts` — `/preorders` added to `PROTECTED_PATHS`.
- `src/lib/server/zenitsu/notifications.ts` — optional `orderId`/`channel` on gate and
  record (backward-compatible; the RPCs gained trailing defaulted parameters).
- `src/lib/server/zenitsu/{tools,conversation,briefing}.ts` — tool union, definitions,
  dispatch, chat set, evidence protocol, briefing records.
- `src/app/api/preorders/orders/route.ts` (Part 4) — post-change notification wiring.
- `vercel.json` — two crons (section 5).
- `docs/STOREFRONT_CONTRACT.md` — section 8, the pre-order contract (section 9).
- `docs/PREORDER_ARCHITECTURE.md` — the pre-Part-2 architecture report the brief asked
  for (section 5 of that document).

### Tests created

`tests/sql/db-preorder.test.ts` (16), `tests/sql/db-preorder-capture.test.ts` (16),
`tests/sql/db-preorder-fulfilment.test.ts` (14), `tests/sql/db-preorder-notify.test.ts`
(8), `tests/preorder-management.test.ts` (13), `tests/preorder-fulfilment.test.ts` (12),
`tests/preorder-notifications.test.ts` (17) — **96 pre-order cases**; two existing tests
updated where the feature legitimately changed their pinned list (briefing records: 5 →
6).

---

## 2. Migrations and their actual application status

| Migration                     | Applied where                     | How it was verified                                                                                                                             |
| ----------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `…_preorder_foundation`       | **Nowhere but the local harness** | PGlite executes it on every `npm test`; `db-preorder.test.ts` asserts behaviour through real RLS.                                               |
| `…_preorder_capture`          | Nowhere but the local harness     | `db-preorder-capture.test.ts` (triggers, writers, counts, settings).                                                                            |
| `…_preorder_fulfilment_admin` | Nowhere but the local harness     | `db-preorder-fulfilment.test.ts` (matrix, gates, tracking validation, append-only history).                                                     |
| `…_preorder_notifications`    | Nowhere but the local harness     | `db-preorder-notify.test.ts` + `db-step4.test.ts` (the pre-existing gate/record suite still passes: the signatures stayed backward-compatible). |

- **No `supabase db push`, no dashboard SQL, no production execution happened.** The
  word "applied" above means "executed by the test harness against a local Postgres",
  nothing more.
- Reversibility: each `down/` file was run in reverse order in one session — Part 4 →
  Part 3 → Part 2 → Part 1 — and the schema returned to its pre-pre-order shape with the
  original Zenitsu gate/record functions restored and callable.
- Safety properties proven by tests: existing products stay `in_stock`; placed orders are
  never rewritten by product edits or conversions; no column is granted to anon; the
  event log has no update/delete path; cost/profit reads are admin-only.

**To go live (owner's call, in order)**: apply the four migrations to the Supabase
project (they are additive; each down exists), deploy this branch, confirm the two new
crons appear on Vercel, then configure section 8.

---

## 3. APIs and backend functions

### HTTP (all admin-session gated with `isAuthorizedAdmin`, JSON, no-store)

| Endpoint                     | Methods | Purpose                                                                                                                                                                                                                                                      |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/api/preorders`             | GET     | Pre-order products with window, message, costs, profit, per-product pre-order counts, threshold state; search/filter/sort/pagination.                                                                                                                        |
|                              | POST    | zod union: `set_threshold` (1–1000), `toggle_accepting` (pre-order products only), `convert_to_stock` (physical-arrival confirmation + quantity 1–1,000,000).                                                                                                |
| `/api/preorders/orders`      | GET     | Status counts from a bounded scan (5000, `capped` disclosed), order list with `!inner` embeds, status filter (incl. `awaiting_payment`, `cancelled_or_refunded`), three-table search with LIKE escaping, payment truth from `nextvo_verified_payments` only. |
|                              | POST    | `set_status` and `save_tracking` → the guarded RPCs; response carries the **real** notification outcome.                                                                                                                                                     |
| `/api/preorders/orders/{id}` | GET     | Full order: every line (in-stock included, empty `allowed_next_statuses`), payment rows + client-reported column named as such, supplier record per product, complete event history (ordered by `seq`), notification log, status vocabulary.                 |
| `/api/cron/preorder-transit` | GET     | Five-day customer transit updates (section 5). Bearer `CRON_SECRET`.                                                                                                                                                                                         |
| `/api/cron/preorder-admin`   | GET     | Daily owner digest (section 5). Bearer `CRON_SECRET`.                                                                                                                                                                                                        |

### Database functions (SECURITY DEFINER, admin check inside, `authenticated`/`service_role` execute only)

- `nextvo_admin_save_product_preorder(uuid, jsonb)` — omitted keys preserve current
  values; validates mode/window/costs/message; audit breadcrumb.
- `nextvo_admin_convert_preorder_to_stock(uuid, integer)` — conversion with inventory
  history; never touches placed orders.
- `nextvo_admin_set_fulfilment_status(uuid, text, text, boolean)` — transition matrix,
  server-enforced confirmation for cancel/refund/delivered, ledger-gated
  `preorder_confirmed`, null-state can only confirm (with a verified ledger row) or
  cancel; appends `status_changed` with `actor_id = auth.uid()` (and a
  `preorder_confirmed` event carrying the payment reference when confirming).
- `nextvo_admin_save_tracking(uuid, jsonb)` — JSON string types enforced, URL shape
  `^https?://[^[:space:]]+$`, date shape before cast, ±2-year bounds (actual ≤ today+1),
  absent key ⇒ preserve stored value, only changed fields in the event, `changed:false`
  on no-op, `last_verified_tracking_update` only when a number exists.
- Triggers: `order_items` capture (snapshot at purchase), `nextvo_verified_payments`
  confirm (paid → confirmed + events).
- Views: `nextvo_admin_product_economics` (admin-only, estimated gross profit),
  `nextvo_preorder_product_counts` (paid counts excluding cancelled/refunded),
  `nextvo_order_item_fulfilment` reads through admin-select RLS.

---

## 4. Admin dashboard features

- **`/preorders`** — threshold card (clamped 1–1000), search + six filter pills
  (all / pre-order / active / disabled / in-stock / approaching) + sort, table with
  product, mode, window, price, supplier cost, total cost, estimated gross profit,
  pre-order count, threshold badges (Reached / Approaching) and pause/resume +
  gated convert-to-stock (requires typing the received quantity after confirming
  arrival). Null money renders `—`. Android-mobile controls via the existing responsive
  classes; no redesign.
- **`/preorders/orders`** — ten count cards (total, awaiting supplier, ordered from
  supplier, in transit from China, arrived in Nigeria, with Speedaf, out for delivery,
  delivered, delayed, cancelled+refunded) that filter on click; search; status filter;
  pagination; the table shows order id, customer, contact (authorised flag), product,
  qty, selling price, supplier cost, est. profit, date paid **from the ledger** (else
  "not verified"), fulfilment status, both tracking numbers, estimated delivery, and an
  Open action. Unloaded counts render `…`, never `0`.
- **`/preorders/orders/{id}`** — payment card separating the ledger verdict from the
  client-reported column ("not evidence of payment"), totals card (Admin-only, labelled
  as estimates), customer card, per-line economics + delivery window + supplier source,
  status change restricted to the **legal next statuses returned by the API** with the
  server-side confirmation gate mirrored in the UI, tracking entry form (numbers, URLs,
  estimated/actual dates) that never pre-fills anything and says "Only enter numbers you
  have actually been given", append-only status history with actor + time + note, and
  the customer communication history with real delivery states (sent/failed/held…).
- **Importer + editor** — `[ ] This is a Pre-Order Product` checkbox reveals the panel
  (min/max, message with the default text, supplier cost, shipping, auto total, selling
  price, auto estimated gross profit, live recalculation); negatives, missing prices and
  invalid ranges are rejected; the existing selling-price system is never overwritten and
  no price is ever auto-raised. The product editor carries the same panel with
  fulfilment-type change behind a confirmation that states placed orders will not change.
- **Mixed orders** — an in-stock line shows its own (non-pre-order) state and never
  waits on the overseas line; each pre-order line has independent status and tracking.

---

## 5. Notification integrations and their verified status

**Provider**: WhatsApp Cloud API through the existing `src/lib/server/whatsapp.ts` —
the only provider in this repository. With `WHATSAPP_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID`
unset, `readWhatsAppConfig()` returns null and every send resolves to
`skipped: "WhatsApp is not configured…"` — **no provider was invented and none was
contacted during this work.**

**Governance**: every send (admin action or cron) runs message → `nextvo_notification_gate`
(rule enabled, dedup, quiet hours, daily cap, min gap; fails closed) → provider →
`nextvo_notification_record`, both now carrying `order_id` (+ channel) so the order's
history page shows holds and outcomes. Six rules seeded; a kind without a rule raises by
design. Transactional kinds (payment/tracking/arrival) have quiet hours and rate gap at
zero — a held one-shot is a message nobody ever sends — while scheduled traffic keeps
real quiet hours (21–7 Lagos for customer transit, 22–6 for owner digests).

**The four customer templates** (in `src/lib/server/preorder-notifications.ts`, wording
follows the brief):

1. after payment confirm — "Hi {name}! Thank you for your Pre-Order on NEXTVO! …
   Estimated delivery: 14-25 days.";
2. after tracking — "Good news! … Tracking Number: {n}. Track here: {url}. Estimated
   delivery: {date}." — **built only from stored values; no number ⇒ no message, no URL
   ⇒ no Track here line, no date/window ⇒ no delivery claim**;
3. every five days in transit — "Update on your Pre-Order {code}: Current status:
   {label}. …";
4. arrived in Nigeria — "… arrived in Nigeria and is now with Speedaf for final
   delivery …".

**Scheduling** (server-side, `vercel.json`, not browser-dependent):

- `preorder-transit` on `0 6 */5 * *` — eligible lines are the four moving statuses
  only (delivered/cancelled/refunded are absent by construction), last sent update older
  than five days or never; lines without a phone are skipped without contacting
  anything; the stamp moves **only** on a provider-accepted send, and a per-day dedup
  key covers a raced retry — two independent idempotency guards.
- `preorder-admin` on `0 8 * * *` — one gated digest to
  `PREORDER_ALERT_PHONE || LOW_STOCK_ALERT_PHONE`: products at threshold, pre-orders
  past `not_ordered_days` (default 3, clamped 1–90), delayed lines. Empty watch list →
  nothing sent; unchanged facts → unchanged text → dedup keeps it silent.

**Immediate admin alerts** from the orders API: new pre-order confirmed (with the
threshold line), threshold reached (demands physical-arrival confirmation), tracking
added, arrived in Nigeria, delayed, and customer-notification failure.

**Verified status — what the tests prove**: template wording and every refusal; gate
before provider; outcome types (`sent` = provider accepted, `failed` = provider
rejected, `suppressed` = gate, `skipped` = unconfigured/missing fact, `not_required` =
no message exists); holds and outcomes recorded against the order; cron secrets,
eligibility and stamp-only-on-send; schedules registered.

**Not verified (stated, not hidden)**: no live WhatsApp message was sent (no credentials
in this environment, and sending real messages was prohibited); no Vercel cron invocation
was observed running; quiet-hour and cap behaviour is proven against the harness clock,
not against a deployed schedule. The storefront sends nothing — the admin does, and the
contract says the storefront must not duplicate it.

---

## 6. Zenitsu integrations

Four **read-only** tools in `src/lib/server/zenitsu/preorder-tools.ts`, registered in
the tool union, definitions, dispatch, `CHAT_TOOLS`, the evidence protocol and
`BRIEFING_TOOLS`:

| Tool                             | Answers                                                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `preorder_fulfilment_overview`   | counts for every status (+ awaiting payment), first 10 lines awaiting supplier / in transit / delayed / in Nigeria; `capped` disclosed |
| `preorder_products_at_threshold` | products at and approaching the configured threshold, with the conversion warning                                                      |
| `preorder_product_performance`   | top pre-order products by paid units with selling price, total cost, estimated gross profit (labelled estimate)                        |
| `preorder_tracking_lookup`       | one order by tracking code: per-line status, both tracking numbers/URLs, dates, last verification                                      |

Properties enforced by test: no `.insert(`, `.update(`, `.delete(` or `.rpc(` anywhere in
the module — reads only; failures return `data_available:false` with the failing query
named (never an empty list dressed as zero); nulls are explained as "nothing recorded".
Supplier purchase / refund / cancel / stock conversion remain the approval-gated
`prepare` tools from the earlier brief — **Zenitsu can announce state, never change it,
and never claims a send succeeded** (the tools do not send). The morning/evening briefing
now includes pre-order fulfilment state as its sixth record.

---

## 7. Tests run and results

`npm test` (node --test, all `tests/*.test.ts` + `tests/sql/*.test.ts`):

```
# tests 1214
# pass 1214
# fail 0
```

- `npm run lint` → **0 errors**; one warning, pre-existing in an untouched file
  (`tests/ai-gateway.test.ts`, unused `ProviderResult`).
- `npm run format:check` → clean. `npx tsc --noEmit` → clean.
- Pre-order-specific: 96 cases across the seven files listed in section 1, including:
  RLS (anon/customer denied on fulfilment, economics, rules, transitions, history);
  admin gates on every writer; ledger-gated confirmation; illegal transitions refused
  with the legal list; confirmation enforced server-side; tracking validation (URL,
  date shape, future dates, JSON types) with preserve-omitted semantics; append-only
  history (update/delete rejected); cost/profit invisible to non-admins; conversion
  requiring typed quantity; threshold clamps; profit honesty (unknown ⇒ null, never 0);
  handoff round-trip; notification wording and refusals; cron contracts; tool
  read-onlyness; down migrations executed in reverse.
- Every migration file is executed by the harness on every run — a migration that stops
  applying fails the suite.
- **No test was skipped, deleted or weakened to pass.** Two existing assertions were
  updated when the feature legitimately changed their subject (the briefing's pinned
  record list, and the orders-API contract tests rewritten from the Part 3
  "not_attempted" placeholder to Part 4's real outcomes).

**Cannot be tested here**: rendered/E2E UI (no browser in this environment — page tests
are source contracts and are labelled as such); live provider delivery; live cron
firing; Supabase-platform behaviours PGlite does not shim (GoTrue sessions, PostgREST
error shapes, Realtime).

---

## 8. Remaining configuration and manual setup

Nothing below was done by this work; each item is a decision or a secret the owner holds.

1. **Apply the four migrations** to the Supabase project (in filename order; downs
   exist). Until then every feature above exists only in code and tests.
2. **WhatsApp credentials** (already the existing pattern): `WHATSAPP_TOKEN`,
   `WHATSAPP_PHONE_NUMBER_ID` (+ optional `WHATSAPP_API_VERSION`). Without them every
   send is honestly `skipped`.
3. **`CRON_SECRET`** — already used by existing crons; the two new crons refuse to run
   without it.
4. **Operator alert number**: `PREORDER_ALERT_PHONE`, falling back to the existing
   `LOW_STOCK_ALERT_PHONE`. Customer messages go to `orders.customer_phone`.
5. **Crons**: `vercel.json` already lists both; they activate on the next deploy of this
   branch. Schedule: transit `0 6 */5 * *`, admin digest `0 8 * * *` (UTC — 07:00 and
   09:00 Lagos).
6. **Tuning** (optional, via the existing settings screen or SQL): threshold
   (`preorder.sales_threshold`, default 5) and not-ordered window
   (`preorder.not_ordered_days`, default 3). Per-customer notification preferences do
   **not** exist in this schema — the per-kind `enabled` flag, quiet hours and caps are
   the preference surface; a true per-customer opt-out is future work.
7. **No production deploy was performed** and none should happen without the owner's
   explicit approval.

---

## 9. Future storefront integration requirements

Full contract: `docs/STOREFRONT_CONTRACT.md` section 8 (no storefront file was touched,
nothing there is live). The checklist:

1. **Identify pre-order products** from `products.fulfilment_type` / generated
   `is_preorder` (+ `preorder_enabled`, window, `preorder_message`). Never infer it from
   stock, price or age; existing products are `in_stock`.
2. **Local vs overseas** = `in_stock` vs `pre_order`; the acknowledgement applies only
   to overseas.
3. **Customer acknowledgement before payment** for every pre-order product: window +
   message shown, explicit separate (unticked) confirmation, then checkout. This is a
   storefront behaviour and a **launch blocker** — nothing in this repo can enforce it.
4. **Delivery estimates**: the window is the purchase-time promise; later estimates come
   from the admin-maintained snapshot and are never derived storefront-side.
5. **Preserve fulfilment in the order**: read the purchase snapshot, never re-join a
   placed order to `products`; changing a product later must not rewrite orders; mixed
   orders (in-stock line with no fulfilment row) must render correctly.
6. **Never expose** `supplier_cost`, `supplier_shipping_cost`, `total_supplier_cost`,
   `estimated_profit`, `nextvo_admin_product_details` or `nextvo_admin_product_economics`
   in any customer payload — including as marketing copy.
7. **Threshold ≠ stock**: conversion happens only when the owner confirms physical
   arrival and types the received quantity; the storefront keeps respecting
   `stock_quantity` as it is.
8. **Customer order-status reads need a new API**: the fulfilment table is admin-scoped
   by RLS and must stay that way; a customer-facing subset must be a new, narrowly
   scoped read (specific columns, RLS to the order's owner) — not the admin endpoints
   with the admin check removed. The four WhatsApp messages are already sent by the
   admin; the storefront must not duplicate them.
9. **Schema first**: nothing may be assumed before the four migrations above are applied
   to the shared project.

---

### Honest summary

The system is complete in this repository: data model, capture, configuration,
dashboard, fulfilment workflow, validated tracking, auditable history, governed
notifications, two scheduled processes, Zenitsu read tools, and the storefront contract
— all implemented as real database objects, real guarded functions, real routes and
real UI, with 96 pre-order tests inside a green 1214-test suite. It is **not** live:
migrations await the owner, credentials await the owner, deploy awaits the owner.
