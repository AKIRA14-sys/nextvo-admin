# ZENITSU — Supplier Intelligence, Web Search, Crawler & Voice: inspection and implementation report

**Date:** 2026-12-11
**Branch:** `arena/95290068-nextvo-admin`
**Status of this document:** written _before_ the first code change, then updated at the end with
what was actually built and what remains blocked. Production database changes are **not applied**
by this work — see "Database migrations" below.

---

## 1. What already exists (Phase 1 findings)

| Area                        | Where                                                                                                                                    | State                                                                                                                                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZENITSU chat UI             | `src/app/(admin)/zenitsu/page.tsx`                                                                                                       | Works. Database-backed history, memory panel, Listen button. No call controls, no logo header.                                                                                                           |
| ZENITSU settings            | `src/app/(admin)/zenitsu/settings/page.tsx` + `src/lib/zenitsu-settings.ts`                                                              | Works. One row in `nextvo_store_settings` (`key = 'zenitsu'`), parsed and validated server-side each turn.                                                                                               |
| Agent, model routing, tools | `src/lib/server/zenitsu/agent.ts`, `src/lib/server/ai/*`, `src/lib/server/zenitsu/tools.ts`, `conversation.ts`                           | Works. Free-only gateway (NVIDIA → Gemini → OpenRouter), tool loop bounded at 4 rounds, tools are data in `TOOL_DEFINITIONS`. Model/provider choice must not change.                                     |
| Call UI                     | `src/app/(admin)/zenitsu/call/page.tsx`                                                                                                  | Works and is heavily regression-tested (source assertions + a jsdom drive in `scripts/preview/call-turn.mjs`). Green/red controls exist _there_, not on the chat screen.                                 |
| Call backend                | `/api/zenitsu/call` (start/end), `/call/turn`, `/call/ring`, `IncomingCallHost`                                                          | Works. Single call system, session cap 15 min, transcripts with origin labels.                                                                                                                           |
| Fish Audio TTS              | `src/lib/server/voice/fish.ts`, `/api/zenitsu/speak`                                                                                     | Works. Free-model allow-list, key-shape diagnostics. The historical "voice id passed as env var name" bug is **already fixed** in `call/turn/route.ts` (asserted by `tests/zenitsu-call-fixes.test.ts`). |
| Supplier tables             | —                                                                                                                                        | **None.** No supplier, supplier-product, research, match or crawler tables exist.                                                                                                                        |
| Product tables / import     | `products`, `product_images`, `product_variants`, `/api/import`, `nextvo_import_history`, product handoff (`src/lib/product-handoff.ts`) | Works. Import = retrieve public metadata → copy images to Storage → hand off to the unified product editor. This is the path an approved supplier candidate must reuse.                                  |
| Review / approval workflow  | `/approvals`, `nextvo_zenitsu_approvals`, `nextvo_zenitsu_decide_approval`                                                               | Works, but it approves _actions_, not product candidates. Product review needs its own queue.                                                                                                            |
| Migrations                  | `supabase/migrations/*.sql`, harness `tests/sql/harness.ts` (PGlite)                                                                     | Works. Migrations are applied **manually** to Supabase; nothing here has been applied to production.                                                                                                     |
| Auth                        | `isAuthorizedAdmin` from JWT `app_metadata`, `nextvo_is_admin()` in SQL, `requireAdmin()` guard                                          | Works and is reused for every new route.                                                                                                                                                                 |

**What had to be modified:** the chat tool registry, the conversation loop (parallel + streaming),
the chat route, the chat page (call controls), the settings page (one new toggle), and the admin
navigation. Everything else is additive.

**What must not change:** the ZENITSU model/provider configuration (`src/lib/server/ai/registry.ts`),
existing conversations, call behaviour, voice configuration, and the approval engine.

---

## 2. Access rules discovered for the supplier sources

### Ebizan (local source)

- `https://www.ebizan.com/marketplace` is publicly readable over HTTPS, server-rendered, with
  `?category=` and `?search=` query parameters. Product pages (`/stores/<seller>/<product>`) expose
  name, price, unit, stock status, description, SKU, seller name, WhatsApp/e-mail and images.
- Listings are **not all Nigerian**: verified observations include sellers in "baoding city,China"
  next to "Allen Avenue, Ikeja Lagos" and "Gbagi Ibadan". Location is therefore read per listing and
  never assumed.
- The site states it does not process payments and shows standard safety tips. Nothing on it
  suggests an authorised public API, so this build treats it as **public HTML** access:
  - a descriptive User-Agent (`NEXTVO-Supplier-Discovery/1.0`),
  - `robots.txt` checked and honoured before any request (refusal is recorded, not worked around),
  - pacing (≥1.2 s between requests to the same host), a per-run page cap, and a database-backed
    hourly rate limit,
  - no login, no bypass of any control; a 403/429 stops the run and is logged as `refused`.
- **Blocked:** there is no authorised Ebizan API and no permission letter on file. If Ebizan later
  publishes an API or grants written permission, the adapter interface (`SupplierAdapter`) already
  has a slot for it (`access_mode: 'api' | 'permitted-html'`).

### International source

- Alibaba and comparable wholesale marketplaces require an account, contractual acceptance and/or
  anti-bot measures. **This build does not crawl them.** The international connector is
  configuration-driven:
  1. `access_mode: 'api'` — an authorised API (base URL + key in server env) mapped by field
     config. This is the intended path (e.g. an Alibaba Open API account held by an eligible adult
     business account holder).
  2. `access_mode: 'permitted-html'` — HTML retrieval allowed **only** when the owner explicitly
     allow-lists the host in `SUPPLIER_CRAWLER_PERMISSION_HOSTS`, i.e. written permission is on
     file. Without the allow-list entry the adapter refuses and says so.
- Without configuration the tool returns `data_available: false` with the exact setup requirement.
  Nothing is faked.

### Tavily

- Server-side only, `TAVILY_API_KEY`, `https://api.tavily.com/search`. Never sent to the browser.
- No key is present in this environment, so live search could not be exercised here; the client
  classifies `not_configured` / `rate_limited` / `provider_error` and the admin screen reports the
  real state.

**Sandbox limitation (stated, not hidden):** this build environment has no outbound internet except
GitHub/npm/PyPI, so live requests to Ebizan and Tavily could not be executed from here. The crawler
and search clients are tested against captured fixtures and through injected transports, and a
`scripts/supplier-probe.mjs` live probe is provided for the owner's machine.

---

## 3. Design decisions

1. **Web search and supplier crawling are separate services.** `src/lib/server/search/tavily.ts`
   searches the web; `src/lib/server/suppliers/*` crawls only the configured supplier sources. They
   share nothing but the normalisation types.
2. **Every external byte is untrusted data.** Crawled/search content is truncated, stripped of
   control characters, labelled with its source URL and returned to the model _as data_ with a fixed
   instruction that it is never an instruction. It cannot reach the system prompt, permissions or
   tool registry.
3. **Nothing publishes and nothing buys.** The only write-shaped tools are `request_approval`
   (existing) and `prepare_product_import` (queues a review candidate). Publishing stays behind the
   existing product editor and the owner's hand.
4. **Model stays.** Streaming and parallelism are orchestration changes around the same gateway and
   the same model catalogue.

---

## 4. Files created / modified, migrations, tools, status

_(Updated after implementation — see the final section of this document.)_
