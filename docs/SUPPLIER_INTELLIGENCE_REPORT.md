# ZENITSU Supplier Intelligence — Build Report

**Repository:** `AKIRA14-sys/nextvo-admin` · **Branch:** `zenitsu/supplier-intelligence` · **Date:** 2026-12-11

## Phase 1 — What already worked, and what this change touched

| Area                | Location                                                                             | State before            | This change                                                                         |
| ------------------- | ------------------------------------------------------------------------------------ | ----------------------- | ----------------------------------------------------------------------------------- |
| ZENITSU chat        | `src/app/(admin)/zenitsu/page.tsx`, `src/lib/server/zenitsu/{conversation,tools}.ts` | Working                 | Tool registry extended; chat surface's allowed set extended                         |
| Approvals queue     | `nextvo_zenitsu_approvals`, `nextvo_zenitsu_action_registry`                         | Working                 | New `import_supplier_product` action registered as `manual`                         |
| Product import      | `products`, `/import`                                                                | Working, approval-gated | Reused: an approved candidate raises a request in the existing queue                |
| Auth / RLS          | `src/middleware.ts`, `nextvo_is_admin()`                                             | Working                 | `/suppliers` added to `PROTECTED_PATHS`; new tables RLS-guarded                     |
| Safe outbound fetch | `src/lib/server/safe-remote-fetch.ts`                                                | Working (SSRF-safe)     | Additive optional `headers` so the crawler reuses it instead of a second fetch path |

**The AI model, provider, gateway free-only rule, voice provider and existing migrations were not modified.**

## Phase 2 — The supplier discovery system

### Supplier sources

| Source                             | Access method                                                                                                                                                                                                                 | Status                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ebizan** (local, NG-first)       | Public, **unauthenticated JSON API** at `/api/marketplace/products` (supports `page`/`limit`/`search`/`category`). No `robots.txt` (404), no login, no bypass. `EBIZAN_API_KEY` is a forward-compatible optional bearer hook. | **Integrated and live-tested** against the real endpoint.                                                                                               |
| **International** (signed B2B API) | Signed request (HMAC-SHA1) to the Alibaba Open Platform shape; base URL configurable.                                                                                                                                         | **Integrated; needs the owner's approved account.** Without `ALIBABA_APP_KEY`/`ALIBABA_APP_SECRET` it reports `not_configured` and **does not scrape**. |

### Modules added

- `src/lib/server/suppliers/` — `types.ts` (adapter contract), `sanitise.ts` (untrusted-text cleaning + fencing + honest country inference), `normalise.ts` (no conversion, no invented fields, `priceLabel`), `crawl.ts` (bounded + polite orchestrator), `match.ts` (multi-signal, explained scoring), `duplicates.ts`, `errors.ts`, `adapters/` (registry, `ebizan`, `international`).
- `src/lib/server/search/tavily.ts` — open-web research, deliberately separate from the crawler, tagged `demandEvidence`.

### 11 new ZENITSU tools

`search_web_products` · `research_product_market` · `discover_supplier_products` · `crawl_ebizan_products` · `search_international_suppliers` · `match_researched_products` · `compare_supplier_prices` · `get_supplier_product_details` · `prepare_product_import` · `get_product_import_reviews` · `get_crawler_status`

Every one is a **read** except `prepare_product_import`, which is a **prepare**: it files a review candidate and adds **nothing** to the catalogue.

### Migration `20261211000000_nextvo_supplier_intelligence.sql`

- **Tables:** `nextvo_suppliers`, `nextvo_supplier_products` (unique `(source, source_product_id)`, `match_text` tsvector + trigger), `nextvo_product_research`, `nextvo_product_matches`, `nextvo_product_import_candidates`, `nextvo_crawler_activity`.
- **Functions:** `nextvo_upsert_supplier_product(text,text,jsonb,jsonb)` (idempotent; `xmax`-based created/updated) and `nextvo_decide_import_candidate(uuid,boolean,text)` (definer, once-only; approval raises a row in `nextvo_zenitsu_approvals`).
- **RLS everywhere**, no `anon` grant. The two "truth" tables are SELECT-only to admins and written solely through the upsert function.
- **Applied here:** verified end-to-end against real Postgres (PGlite). **Pending:** `supabase db push` (or apply in the SQL editor) against project `eagalzikryikfibqcpsr`.

### Honesty guarantees baked in

- **No invented money.** `price` and `currency` are separate columns; a bare amount with no stated currency is stored with `currency = null` and rendered "currency not stated by the source". Nothing is converted.
- **No assumed Nigeria.** Country is inferred from the published address; an unstated country is `null` and `nigeria_verified` stays false. The live Ebizan sample resolves to **China**, not Nigeria.
- **Untrusted text is fenced.** Supplier titles/descriptions are sanitised and wrapped as data, so a listing cannot instruct the model.
- **Not configured ≠ found nothing.** The international source and Tavily report `not_configured` honestly.

## Verification

| Check                          | Result                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `npm run format:check`         | Pass                                                                                                      |
| `npm run lint`                 | **0 errors** (1 pre-existing warning in `tests/ai-gateway.test.ts`)                                       |
| `npm run typecheck`            | Pass                                                                                                      |
| `npm test`                     | **848 pass / 0 fail** (baseline 815; +33 new)                                                             |
| `npm run build`                | Pass — new `/suppliers` page and `/api/suppliers/*` routes compile                                        |
| New SQL tests vs real Postgres | **11 pass** (RLS, idempotent upsert, once-only decision, no-conversion, registry row)                     |
| Live Ebizan adapter            | **Pass** — 3 real products read; supplier country resolved to China; price shown as "currency not stated" |

## Remaining setup required

1. **Apply the migration** to Supabase `eagalzikryikfibqcpsr`.
2. **`TAVILY_API_KEY`** for web research (before that, the tools say so honestly).
3. **`ALIBABA_APP_KEY` / `ALIBABA_APP_SECRET`** (owner's approved Alibaba Open Platform account) for international sourcing.
4. Optional: **`EBIZAN_API_KEY`** if Ebizan begins requiring authorised access.
