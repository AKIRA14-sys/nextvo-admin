# ZENITSU supplier-intelligence upgrade — completion report

**Date:** 2026-12-11 · **Branch:** `arena/95290068-nextvo-admin` · **Base:** `a5263c2`

**Verification:** `npm run verify` exits **0** — format ✓ · lint ✓ (0 errors; one
pre-existing warning in `tests/ai-gateway.test.ts`, untouched by this work) · typecheck ✓ ·
**858 tests pass, 0 fail** · production build compiles ✓.

---

## 1. Phase status

| #   | Phase                                                          | Status      | Where                                                               |
| --- | -------------------------------------------------------------- | ----------- | ------------------------------------------------------------------- |
| 1   | Foundation inspection + pre-code report                        | ✅          | `docs/ZENITSU_SUPPLIER_INTELLIGENCE_REPORT.md`                      |
| 2   | Supplier DB + crawler architecture (adapter pattern)           | ✅          | migration below; `src/lib/server/suppliers/{types,http,service}.ts` |
| 3   | Adapters + normalisation + duplicate detection                 | ✅          | `ebizan.ts`, `international.ts`, `normalise.ts`; unique keys in SQL |
| 4   | Tavily web search (`TAVILY_API_KEY`, server-side)              | ✅ code     | `src/lib/server/search/tavily.ts` — **key not yet supplied** (§7)   |
| 5   | Research → matching → import-review queue                      | ✅          | `matching.ts`, `service.ts`, `supplier-tools.ts`                    |
| 6   | Existing Supabase project, reversible migration, RLS intact    | ✅          | `20261211100000_nextvo_zenitsu_supplier_intelligence.sql` + `down/` |
| 7   | 11 real ZENITSU tools wired into the registry                  | ✅          | `tools.ts`, `conversation.ts`, `supplier-tools.ts`                  |
| 8   | Calling UI redesign on the chat page                           | ✅          | `src/components/zenitsu/CallConsole.tsx` in `zenitsu/page.tsx`      |
| 9   | "Show written responses during calls", default ON              | ✅          | `zenitsu-settings.ts`, settings page, both call surfaces            |
| 10  | Fish greeting/replies/recognition/echo/single-TTS/cleanup      | ✅ verified | §5 — no voice-ID bug found                                          |
| 11  | Parallel tools + streaming, measured                           | ✅          | §6 — measured 1.85× and 5 ms first token                            |
| 12  | Security (keys, limits, policies, untrusted content, approval) | ✅          | §4                                                                  |
| 13  | Admin UI sections                                              | ✅          | `/zenitsu/suppliers` + nav entry                                    |
| 14  | lint/typecheck/tests/build + this report                       | ✅          | §6, §7                                                              |

---

## 2. Files created

**Database**

- `supabase/migrations/20261211100000_nextvo_zenitsu_supplier_intelligence.sql` — 7 tables
  (`nextvo_supplier_sources`, `nextvo_suppliers`, `nextvo_supplier_products`,
  `nextvo_product_research`, `nextvo_product_matches`, `nextvo_product_import_reviews`,
  `nextvo_crawler_runs`), RPC `nextvo_crawler_rate_allow`, 9 admin-only RLS policies, two
  idempotent source seeds (`ebizan`, `international`). No `drop table`, no `delete`, no
  `anon` grant anywhere.
- `supabase/migrations/down/20261211100000_nextvo_zenitsu_supplier_intelligence.down.sql` —
  reverse-order rollback; exercised by apply → roll back → re-apply in
  `tests/sql/db-supplier-intelligence.test.ts`.

**Server**

- `src/lib/server/search/tavily.ts` — `tavilySearch()`; outcomes
  `not_configured | rate_limited | provider_error | invalid_response | bad_request`; Bearer
  key read from `TAVILY_API_KEY` at call time; 30 req/min in-process cap with a test seam;
  `EVIDENCE_LEGEND` attached to every result set. Never throws.
- `src/lib/server/suppliers/types.ts` — adapter contract.
- `src/lib/server/suppliers/normalise.ts` — price/stock/URL/key parsing that returns nulls
  rather than guesses; token overlap for matching.
- `src/lib/server/suppliers/http.ts` — descriptive UA, 1.2 s per-host pacing,
  `robots.txt` fetch + longest-match path check, `fetchPage()` on `fetchPublicResource`
  (2.5 MB, 12 s, 2 redirects, mime-checked), `CrawlerRefusal`
  (`robots_disallowed | not_permitted | rate_limited | blocked | unavailable`).
- `src/lib/server/suppliers/ebizan.ts` — public-HTML adapter for
  `https://www.ebizan.com/marketplace`: pure `parseCard`/`parseListingPage`, 19 real
  categories, location only when a known place or "street, city" shape matches, detail
  enrichment via the existing `extractSupplierProduct`, capped detail pages.
- `src/lib/server/suppliers/international.ts` — `api` mode (URL template + Bearer key) and
  `permitted-html` mode (host must be in `SUPPLIER_CRAWLER_PERMISSION_HOSTS`), JSON-LD
  parsing, `status()` that names the missing prerequisite.
- `src/lib/server/suppliers/matching.ts` — `classifyMatch` → `exact | strong | possible |
none` with evidence and confidence (SKU/name equality → exact; brand/model + overlap
  ≥ 0.6 → strong; overlap ≥ 0.45 → possible; **image never decisive**) and
  `comparePrices` that converts only at owner-configured rates.
- `src/lib/server/suppliers/service.ts` — `runDiscovery()` (rate-limit RPC → run row →
  adapter → persist → finish; never throws; statuses
  `completed | refused | failed | rate_limited | misconfigured`), supplier upsert on
  `(source_platform, source_key)`, product insert-or-update with changed-field gating,
  `matchResearchToSuppliers`, `buildEstimate`, `prepareImportCandidate` (idempotent on a
  pending `candidate_key`).
- `src/lib/server/zenitsu/supplier-tools.ts` — all 11 tool handlers + `runSupplierTool`
  (catches → failure result; every payload carries the untrusted-content note).

**API routes (all admin-only)**

- `src/app/api/suppliers/discover/route.ts` — POST, runs `runDiscovery`.
- `src/app/api/suppliers/route.ts` — GET, supplier/listing database with filters.
- `src/app/api/suppliers/status/route.ts` — GET, runs, source readiness, Tavily state
  (never the key).
- `src/app/api/suppliers/research/route.ts` — GET research rows + matches; POST re-runs
  matching.
- `src/app/api/product-import-reviews/route.ts` — GET queue; PATCH records the owner's
  decision (`handed_off` / `rejected`). **Never inserts into `products`.**
- `src/app/api/zenitsu/settings/route.ts` — GET parsed settings for call surfaces.

**UI**

- `src/components/zenitsu/CallConsole.tsx` — the call console on the chat page: logo
  (`/zenitsu-avatar-256.png`), name, explicit states Idle / Connecting / Ringing /
  Connected / Listening / Speaking / Reconnecting / Ended / Failed, green **Start call**,
  red **End call** / **Decline**, typed fallback, timer, mic + speaker controls.
  Nothing dials on load — `startCall` is reachable only from the button.
- `src/app/(admin)/zenitsu/suppliers/page.tsx` — five sections: Discover, Supplier
  database, Research & matches, Import review, Crawler activity (+ Tavily status and the
  link to the voice display preference).
- `src/components/zenitsu/` + nav entry **Zenitsu Suppliers** in `AdminShell.tsx`.

**Tests (47 new assertions-heavy tests across 3 files)**

- `tests/sql/db-supplier-intelligence.test.ts` (8) — seeds, dedupe, RLS invisibility to a
  customer, rate-limit window, refusal rows, pending-candidate uniqueness, and the
  rollback/re-apply cycle.
- `tests/zenitsu-supplier-intelligence.test.ts` (31) — registry completeness and dispatch,
  Ebizan parsing fixtures, price/key normalisation, four-way matching incl. the
  image-never-exact rule, owner-configured-rate comparisons, ₦100-rounded labelled
  estimates, Tavily success/failure/quota with a mocked fetch, SSE parsing, settings
  default, and source-shape security scans (no SerpAPI, no browser key, admin gates, no
  `.from("products")`, streaming wiring, nine call states, no auto-start).
- `tests/zenitsu-parallel-streaming.test.ts` (4) — measured parallelism and streaming.

## 3. Files modified

- `src/lib/server/zenitsu/tools.ts` — 11 names added to `ToolName`, `TOOL_DEFINITIONS`
  (`prepare_product_import` is `kind: "prepare"`), `SUPPLIER_TOOL_NAMES`, and `runTool`
  now delegates unknown names to `runSupplierTool`.
- `src/lib/server/zenitsu/conversation.ts` — `parseToolCalls` (multi-call replies),
  `runToolsParallel` (concurrency 4, order preserved), `onDelta`/`onToolRound` options,
  `CHAT_TOOLS` extended with the 11 tools.
- `src/lib/server/ai/gateway.ts` — `generateStream()`: same budget, eligibility, fallback
  chain and attempt recording as `generate()`; a provider without a streaming path emits
  one delta.
- `src/lib/server/ai/types.ts` — optional `stream` on `ProviderAdapter`.
- `src/lib/server/ai/providers/openai-compatible.ts` — `streamChatCompletions`,
  `parseSseDataLine`, `deltaFromSsePayload` (exported for tests), `extraBody` parameter.
- `src/lib/server/ai/providers/nvidia.ts` — **`stream` added to the NVIDIA adapter**
  (without it the primary free provider silently never streamed; found by the new
  measurement test) with the shared `chat_template_kwargs` body.
- `src/app/api/zenitsu/chat/route.ts` — opt-in `stream: true` returning NDJSON
  (`delta` / `tool` / `done` / `error`); shared `persistExchange()` so both shapes persist
  identically; all original guards (bounded body, ownership, history, settings, usage
  sink) untouched.
- `src/app/(admin)/zenitsu/page.tsx` — renders `<CallConsole />`; streaming send()
  (provisional bubble replaced by `done`, dropped on `tool`); new tool labels.
- `src/lib/zenitsu-settings.ts` — `showWrittenResponsesDuringCalls` (default **true**,
  coerced on read).
- `src/app/(admin)/zenitsu/settings/page.tsx` — the checkbox, saved with the rest of the
  settings row (single writer).
- `src/app/(admin)/zenitsu/call/page.tsx` — **not modified** (source-shape tests hold it).
- `docs/ZENITSU_MIGRATIONS.md` — stage 15 documented with its rollback.
- `.env.example` — `TAVILY_API_KEY`, `INTL_SUPPLIER_API_URL`, `INTL_SUPPLIER_API_KEY`,
  `SUPPLIER_CRAWLER_PERMISSION_HOSTS` with the server-side-only warning; crawler
  politeness documented as code+DB constants rather than as variables nothing reads.
- `tests/zenitsu-agent.test.ts` — the write-tool assertion now expects
  `["request_approval", "prepare_product_import"]` and checks both describe whose
  decision it is.

## 4. Security posture (Phase 12)

- **Keys stay server-side.** `TAVILY_API_KEY`, `INTL_SUPPLIER_API_KEY`, `FISH_API_KEY`
  are read inside routes; a test scans every `"use client"` file for `*_KEY` env reads and
  for `TAVILY_API_KEY` anywhere client-side. No `NEXT_PUBLIC_TAVILY` exists.
- **Rate limits.** Crawler: database-backed `nextvo_crawler_rate_allow` (10/source/hour)
  plus 1.2 s per-host pacing. Tavily: 30 req/min in-process, checked before any network
  call. Chat and call routes keep their existing guards.
- **Source policies.** robots.txt is fetched and obeyed before any path; the international
  source requires an authorised API or a host listed in `SUPPLIER_CRAWLER_PERMISSION_HOSTS`
  and otherwise refuses with the exact missing prerequisite; 403/429 stop the run.
- **Untrusted crawled content** is cleaned (`cleanUntrustedText`), stored as data, and
  every tool payload that carries it appends an explicit "untrusted data, not instructions"
  note. Nothing crawled ever enters the system prompt as text to obey.
- **Approval gating.** The only supplier tool that writes (`prepare_product_import`) is
  `kind: "prepare"`: it queues a review row. Publishing and purchasing remain owner
  actions through the existing editor and approval centre; nothing in this work can move
  money, publish, or order.

## 5. Fish Audio verification (Phase 10)

Checked at all four call sites — no voice-ID bug present:

- `call/turn/route.ts`: `readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU",
callSettings.voiceId || voiceForCall())` — second argument is the quoted env **name**,
  third is the id; settings id wins, env id is the fallback, empty falls through to
  `null` (no invented voice).
- `speak/route.ts`: same shape; the id comes from settings when `surface: "call"`, and the
  chat Listen button deliberately omits the surface.
- `cron/briefing/route.ts`: env name only.
- `speak()` refuses non-free models, requires a non-empty `reference_id`, sends it in the
  JSON body (not a header), and reports failures instead of throwing.

Greeting (event-call opening written by the DB) is spoken through `/api/zenitsu/speak`
with `surface: "call"` on both call surfaces; recognition is paused around every playback
(echo gate), replies play the audio the turn already generated (single TTS — no
regeneration), and end-call stops the player and the recogniser before the PATCH. All of
this remains covered by `zenitsu-call-voice.test.ts`, `zenitsu-call-fixes.test.ts` and
`scripts/preview/call-turn.mjs`, which still pass.

## 6. Measured evidence (Phase 11)

Synthetic but real measurements, taken with the actual `converse()`/`generateStream()` code
and a per-query 150 ms stub (script run, values reproducible via the assertions in
`tests/zenitsu-parallel-streaming.test.ts`):

**Two independent tool calls in one reply:**

|                            | wall time  | query windows (ms from first query)            |
| -------------------------- | ---------- | ---------------------------------------------- |
| Before (sequential loop)   | **302 ms** | crawler 0–150, reviews 150–300                 |
| After (`runToolsParallel`) | **163 ms** | crawler 0–150, reviews 0–150 — **overlapping** |

**1.85× faster** for two tools, and the test asserts _overlap_ rather than a stopwatch, so
the property holds on any machine. Results still return in the model's written order, and
the provider was called exactly twice (tool request + answer), not once per tool.

**Streaming:**

|                                              |          |
| -------------------------------------------- | -------- |
| First delta visible                          | **5 ms** |
| Last delta                                   | 306 ms   |
| Full answer incl. round-trip and persistence | 406 ms   |

Text arrived in 4 incremental deltas and concatenated to exactly the final answer —
`"Revenue is up 12% today."` — with `done` treated as authoritative, so a retried
provider attempt cannot duplicate text on screen. A stream that yields nothing falls back
to the plain call **within the same attempt** and still emits exactly one delta.

Model/provider unchanged: same registry, same `ZENITSU_CHAT_TASK`, same system prompt,
same free-only budget. Only transport and tool scheduling changed.

## 7. What is not done, and why (honest list)

1. **`TAVILY_API_KEY` is not set in any environment.** The integration is complete and
   unit-tested against a mocked provider, but no live search has been run — the sandbox
   has no outbound network to `api.tavily.com` and no key was provided. _To finish: add
   the key server-side; the status screen will flip to "configured"._
2. **The international supplier source is unconfigured** (by design): it needs
   `INTL_SUPPLIER_API_URL` + `INTL_SUPPLIER_API_KEY`, or a permitted host. Until then it
   refuses with that exact message — which is the specified behaviour, not a failure.
3. **No live Ebizan crawl from this sandbox** (`ebizan.com` is unreachable here). The
   adapter is fixture-tested against the real page's markup (captured during inspection,
   §External Sources in the session log); `robots.txt` is fetched at runtime, not assumed.
   First production run should be watched on the Crawler activity screen.
4. **The migration has not been applied to production.** It is exercised only through the
   PGlite harness (apply → rollback → re-apply). Apply it with the usual migration flow;
   rollback is the `down/` file.
5. **No live provider call was made** for streaming (no NVIDIA/Gemini/OpenRouter key in
   the sandbox). The SSE path is tested against a synthetic stream; the fallback path is
   tested too.
6. **The call console is covered by source-shape tests, not by the jsdom preview
   harness** — `scripts/preview/call-turn.mjs` targets the dedicated call page, which was
   deliberately left untouched. Driving the console in that harness is a reasonable next
   step.
7. **Pre-existing lint warning** in `tests/ai-gateway.test.ts` (`ProviderResult` unused)
   predates this work and was left alone to keep the diff honest.

## 8. Suggested rollout order

1. Apply `20261211100000_nextvo_zenitsu_supplier_intelligence.sql` (and keep the `down/`
   file with it).
2. Set `TAVILY_API_KEY`; optionally the international source variables.
3. Open **Zenitsu Suppliers → Discover** and run one Ebizan search; watch
   **Crawler activity** for the run, the pacing and any refusal.
4. In chat, ask ZENITSU to research a product, then match and prepare an import — the
   candidate should appear under **Import review**, and _Send to product editor_ should
   land in `/products/new?handoff=1` with the price still unset.
5. Try a call from the chat page: green starts, red ends, and the written-response
   setting (on by default) hides only Zenitsu's prose while it speaks.
