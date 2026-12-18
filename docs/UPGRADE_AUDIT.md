# NEXTVO Admin upgrade — Phase 1 repository audit

Inspect-only snapshot taken before implementation. Sources: full route/migration/test
inventory, the AI/Zenitsu file set, Vercel project state, and PR history via `gh`.

## 1. Stack (verified from `package.json`, not assumed)

Next.js 15.5 · React 19.3 · TypeScript 5.9 · Zod 4 · Recharts 3 · `@supabase/ssr` 0.12 /
`supabase-js` 2.119 · `qrcode` 1.5 (already a dependency) · `lucide-react` · `undici`.
Dev: ESLint 9 + `eslint-config-next` 15.5, Prettier 3.10, `node:test` via tsx,
**PGlite** (`@electric-sql/pglite`) powers `tests/sql/*`, jsdom, esbuild, resvg.
One-command verify chain exists: `npm run verify`
(`check:sw → format:check → lint → typecheck → test → build`).

## 2. Routes

- **30 pages**: auth (login/forgot/reset/unauthorized), dashboard, analytics, products
  (+[id] editor), categories, inventory, orders (+[id]), customers, payments, reviews,
  shipping-zones, profit, margin, import, approvals, storefront-settings, settings,
  account, zenitsu (chat, call, call/history, settings, suppliers), share/receive.
- **54 API routes**: crons (briefing, event-calls, low-stock), import, mobile (24 —
  bearer-auth `/api/mobile/**` from PR #31/#32), notify/order, payments/[provider],
  product-import-reviews, products/ai-draft, share/receive, suppliers (4),
  zenitsu (chat, speak, settings, conversations, memories, approvals, call×6, export×3).
- **No server actions** (all mutations via API routes/RPCs).
- `src/middleware.ts` protects admin paths, skips `/api/mobile/` (bearer) and public paths.

## 3. Database

15 migrations in-repo (2026-11-14 → 2026-12-15) + `down/` files. Key facts:

- Storefront tables (`products`, `product_variants`, `orders`, …) pre-exist in the shared
  Supabase project; `tests/sql/storefront-stub.sql` mirrors them for PGlite tests.
- **`20261206120000_repair_product_variant_write_access.sql` already fixes the historic
  `permission denied for table product_variants`** (re-pins `nextvo_admin_save_product`
  as SECURITY DEFINER owned by postgres, re-asserts privileges, no anon widening);
  covered by `tests/product-variant-permissions.test.ts`.
- `20261207120000_nextvo_bi_revenue_accuracy.sql` = verified-revenue-only BI rules.
- `20261209090000_nextvo_publication_capture_fix.sql` = publication events fire on every
  publish path (incl. service-role), feeding notifications + Zenitsu events.
- `20261211100000_nextvo_zenitsu_supplier_intelligence.sql` = 7 supplier tables (PR #28).
- `20261215100000_nextvo_zenitsu_mobile.sql` = call events/summaries/push devices.
- Orders already carry `rider_name`, `rider_phone`, `delivery_pin`, `tracking_code`,
  `status`, `payment_status` (free-text rider assignment, audited status changes).

## 4. AI / Zenitsu (existing architecture — extend, never replace)

`ai/gateway.ts` (438) + `ai/registry.ts` (188: `MODELS`, `isEligible`,
`candidatesFor`, `paidModelsAllowed`, `costOf`) + providers nvidia/gemini/
openai-compatible (Groq adapter) + `ai/usage.ts` (cost accounting).
`zenitsu/`: tools (957), supplier-tools (752), conversation (613 — streaming),
agent (219), briefing (214), execution (193 — approvals), history (184), memory (167),
notifications (154), **dates (141 — Africa/Lagos calendar)**, event-calls (235),
call (69), guard (37 — `requireAdmin`/`isDenied`). `voice/fish.ts` (302) with
documented auth-error handling. `zenitsu-settings.ts` (188) persists to
`nextvo_store_settings`.

**Already present (verify, do not rebuild):** streaming + parallel streaming tests,
copy/retry/stop UI (chat page), `end_current_call` tool (call/turn routes confirm the
server records it), speak-first opening line (call page speaks the DB opening transcript
via `/api/zenitsu/speak` when a turn carries no audio — PR #25/#26), Lagos time in the
agent prompt + `dates.ts`, Tavily search (`search/tavily.ts`, honest "not configured"
message, rate state), supplier intelligence (adapters/crawl/match/import review),
briefing crons at `0 6 * * *` and `0 19 * * *` UTC = **07:00 / 20:00 Africa/Lagos**
(exactly the requested schedule — no duplicate jobs needed).

## 5. Money & dashboard

Dashboard is a client page reading Supabase directly with Lagos-day arithmetic; revenue
flows from `bi_revenue_accuracy` (verified payments only). `orders-dispatch.ts` owns
payment badges (`unpaid/pending/commitment_paid/paid/failed/refunded/cancelled`),
money breakdown reads stored columns (storefront RPC owns arithmetic). ₦2,480,000 /
₦1,248,300 figures are banned unless the DB independently verifies them — tests
`zenitsu-no-fake-data.test.ts` and `zenitsu-bi.test.ts` enforce honesty.

## 6. Gaps found (work to do)

| #   | Area                   | State                                                                                      | Gap                                                                                                                            |
| --- | ---------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| G1  | Product identity QR    | none (only order rider-slip QR exists)                                                     | permanent per-product QR + admin UI (view/download/print/copy)                                                                 |
| G2  | Product payment QR     | none                                                                                       | static reusable `/pay/{slug}` QR, no amount/ref in QR                                                                          |
| G3  | Rider management       | free-text `rider_name/rider_phone` on orders + rider-slip QR                               | rider profiles, registry CRUD, assignment/reassignment, delivery status timeline with timestamps, restricted rider permissions |
| G4  | Model switching UI     | registry has eligibility/cost logic; settings page only exposes temperature/maxReplyTokens | admin UI: providers/models/configured/free status, test, save, revert, last-known-good, audit log                              |
| G5  | Storefront contract    | implicit                                                                                   | written integration contract (QR routes, pay route, slug redirects, rider API, publication sync)                               |
| G6  | Security review record | enforced piecemeal                                                                         | documented review (auth/RLS/env/AI-tools/payments)                                                                             |
| G7  | Product lifecycle      | `draft`/`published` + import-review queue (Review/Approved)                                | document mapping to Draft→Review→Approved→Published; no schema rebuild needed unless gaps appear in testing                    |

## 7. PR #27 (open, CONFLICTING)

`zenitsu/supplier-intelligence`, 26 files, +3738/−7. Its subject matter (supplier
adapters, tavily, supplier-tools, import reviews, nav/middleware entries, tests) was
**re-implemented and merged via PR #28** on a later base; GitHub reports
`mergeable: CONFLICTING` and its migration (`20261211000000_nextvo_supplier_intelligence`)
differs from main's `20261211100000_nextvo_zenitsu_supplier_intelligence`. Action:
do **not** merge; compare file-by-file for anything useful that main lacks, preserve it
as normal commits on this branch, then leave PR #27 untouched (no merge/close without
approval).

## 8. Environment variables actually read by code

`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`/`_ANON_KEY`,
`NEXT_PUBLIC_STOREFRONT_URL`, `NEXT_PUBLIC_STORE_NAME`, `NEXT_PUBLIC_STORE_CURRENCY`,
`SUPABASE_SERVICE_ROLE_KEY`, `PAYSTACK_SECRET_KEY`, `FLUTTERWAVE_SECRET_HASH`,
`FISH_API_KEY`, `CRON_SECRET`, `BRIEFING_ALERT_PHONE`, `LOW_STOCK_ALERT_PHONE`,
`TAVILY_API_KEY` (via `tavily.ts` env param), `FIREBASE_SERVICE_ACCOUNT_JSON` +
`FIREBASE_PROJECT_ID`/`FIREBASE_CLIENT_EMAIL`/`FIREBASE_PRIVATE_KEY` (via
`fcm.ts` env param), AI provider keys read inside `ai/providers/*`. All server-side;
none exposed to the browser (enforced by `permissions-policy`/tests).

## 9. Tests

66 unit/route test files + 10 PGlite SQL tests (RLS, migrations, refusals) + harness.
Last full green before this project: **949/949**, build 33/33.

## 10. PWA

`public/sw.js` (validated by `check:sw`), manifest + icons, `PwaClient.tsx`, share
target (`/share/receive`). Push: Admin has no web-push; Zenitsu push is FCM via the
Android app (tested path exists: `/api/mobile/devices/test-push`). Web push for the
Admin itself is NOT implemented — documented as out of scope, not claimed.
