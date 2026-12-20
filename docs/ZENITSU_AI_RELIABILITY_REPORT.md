# NEXTVO ZENITSU — AI Reliability, Call Control, Live Clock, Catalogue Accuracy & AI Model Management

**Final report — all 15 required items.**
Branch: `arena/4b541220-nextvo-admin` · Date: 2026-12-11 · Nothing in this report was deployed; no migration was applied; no PR was merged by the agent.

---

## 1. Root causes found (and fixed)

| #   | Defect                                                             | Root cause                                                                                                                                                                                                                                                                                                   | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Hangup depended on the model choosing `end_current_call` correctly | No deterministic path: detection lived only in prompt/tool-protocol space; the browser `endCall` also ignored the PATCH response (`res.ok` never checked), so a failed end still showed "Call ended"                                                                                                         | Server-side phrase detection in the turn route **before** any AI generation, reusing the admin-scoped idempotent `nextvo_call_end` RPC with `ended_at` read-back; `endCall` now validates the response, retries once, and on failure returns to live controls with the error shown — never a fake success                                                                                                                                                                             |
| 2   | "What time is it" answers were unreliable                          | The prompt had static Lagos rules but **no per-turn authoritative timestamp**; no `get_current_datetime` tool existed                                                                                                                                                                                        | New `clock.ts` (Intl, `Africa/Lagos`, fixed UTC+1 asserted in tests) injected into **every** turn's system prompt from a fresh `now()`; new `get_current_datetime` tool in chat + call sets                                                                                                                                                                                                                                                                                           |
| 3   | Product questions could be answered from guesses                   | No tool listed actual products; `catalog_summary` existed (exact counts) but there was no name/price/stock listing, pagination, or source separation                                                                                                                                                         | New `list_catalog_products` (exact `count: exact` totals, page/page_size/total_pages/more, status + sanitised name search, null fields omitted not invented, `source` line excluding supplier/import data); `catalog_summary` gained a source line                                                                                                                                                                                                                                    |
| 4   | Unrelated tool success could "validate" other numbers              | No server-side evidence mapping; no rule block tying each figure class to its verifying tool                                                                                                                                                                                                                 | `evidenceProtocol(allowed)` — per-surface question→required-tool mapping plus the never-invent rules (unrelated success validates nothing, failed query is never success, unavailable ≠ zero, empty is labelled zero with its source, supplier data never mixed with store, pagination offered)                                                                                                                                                                                       |
| 5   | Saved model silently ignored at runtime (confirmed defect)         | `/api/ai/models` tested and saved with `task: "classification"` while chats/calls run `conversation`. `nvidia/nemotron-3.5-bolt-e4b` is classification-eligible but **not** conversation-eligible: test passed → save passed → gateway's `preferModel` honestly no-op'd it → owner saw a pref that never ran | Test task defaults to `conversation` (validated against `AI_TASKS`); save **gated** on conversation eligibility with an explanation listing what the model _can_ do; responses carry per-task `supportedTasks`; gateway reports `requested.{used,reason}` on every result; **strict mode** fails with `strict_model_unavailable` ("No other model was tried") instead of substituting; chat/call surfaces show "Zenitsu is currently using: Provider — model" + fallback/skip context |
| 6   | Knowledge and instructions had no approval/version lifecycle       | Only a flat `instructions` field existed; no knowledge storage at all                                                                                                                                                                                                                                        | New knowledge/teach/version tables (migration file), approved-only structured retrieval into every turn, publish/rollback instruction flow with empty/oversized guards, settings save records a version when the live text changes                                                                                                                                                                                                                                                    |
| 7   | Usage log could not answer reliability questions                   | `nextvo_ai_usage` had no requested-model, fallback or turn grouping; no analytics surface                                                                                                                                                                                                                    | Migration file adds `turn_id/requested_provider/requested_model/attempt_index/fallback_used`; sink writes them with a base-insert fallback; pure `summariseUsage` + read-only `/api/ai/usage` + "Usage & reliability" section with filters                                                                                                                                                                                                                                            |

## 2. Files changed (brief-only delta vs the merged baseline `9c7ba9e`)

**38 files changed, +5,210 / −39** across 9 commits. New files (selected):

- `src/lib/server/zenitsu/hangup.ts`, `src/lib/server/zenitsu/clock.ts` — detection phrases; Lagos clock + prompt block
- `src/lib/server/zenitsu/knowledge.ts`, `src/lib/server/zenitsu/instructions.ts` — CRUD/state machine/audit; instruction draft-publish-rollback
- `src/lib/server/ai/analytics.ts` — pure usage aggregation
- `src/app/api/ai/management/route.ts`, `src/app/api/ai/usage/route.ts` — provider/assignment read model; read-only analytics
- `src/app/api/zenitsu/knowledge/route.ts`, `src/app/api/zenitsu/instructions/route.ts` — admin + audited
- `src/app/(admin)/ai-management/page.tsx` — Zenitsu AI Control Centre
- `src/app/(admin)/zenitsu/knowledge/page.tsx` — Knowledge / Teach / Instructions editors

Modified (selected): `src/lib/server/zenitsu/{tools,conversation}.ts` (new tools, clock + knowledge + evidence blocks), `src/lib/server/ai/{gateway,types,usage}.ts`, `src/app/api/ai/models/route.ts`, `src/app/api/zenitsu/{chat,call/turn}/route.ts`, `src/app/(admin)/zenitsu/{page,call/page,settings/page}.tsx`, `src/lib/{admin-nav.ts,ai-model-panel.ts,zenitsu-settings.ts}`, `src/middleware.ts`, `docs/ZENITSU_MIGRATIONS.md`.

## 3. New features

1. **Deterministic self-hangup** — phrase detection before generation, DB-confirmed end, honest failure, deduped/validated `endCall` with retry.
2. **Live Lagos clock** — per-turn injection + `get_current_datetime` tool (date, time, weekday, timezone, UTC, local ISO, human-readable).
3. **Catalogue retrieval** — `list_catalog_products` with exact totals, pagination and source separation; evidence protocol for all figure classes.
4. **Task-correct model management** — conversation-gated saves, per-task `supportedTasks`, requested-vs-actual reporting, strict vs automatic fallback (owner-switchable, safe default = automatic), visible actual-model indicator on chat and calls.
5. **Zenitsu AI Control Centre** (`/ai-management`) — provider states (Connected / Missing config / Disabled / Unavailable computed from real key presence + registry, never from an adapter existing), assignment + strict toggle + revert, two-slot testing playground (real, tool-free, read-only completions), Usage & reliability analytics with filters and recent activity.
6. **Knowledge layer** — Knowledge Base (10 categories, draft→pending→approved→archived), Teach Zenitsu examples, approved-only retrieval into every turn, instruction drafts/publish/rollback with version history, audit rows for every change.
7. **Honest unsupported labelling** — fine-tuning and key editing explicitly unsupported with reasons; tokens labelled unavailable; fallback metrics n/a until migration.

## 4. Migrations created (FILES ONLY — not applied)

| File                                                                   | Contents                                                                                                                                                |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase/migrations/20261211130000_nextvo_ai_usage_observability.sql` | Adds `turn_id`, `requested_provider`, `requested_model`, `attempt_index`, `fallback_used` + partial index to `nextvo_ai_usage`                          |
| `supabase/migrations/20261211140000_nextvo_zenitsu_knowledge.sql`      | `nextvo_zenitsu_knowledge` (+ revisions), `nextvo_zenitsu_teach_examples`, `nextvo_zenitsu_instruction_versions`; RLS admin-gated, `revoke … from anon` |

**No migration was executed anywhere.** Applying them requires the owner's explicit permission. The code degrades honestly until they are applied (usage sink falls back to base columns → `fallback_available: false`; knowledge routes return a clear error until the tables exist). Documented in `docs/ZENITSU_MIGRATIONS.md` (Stage 17 + sibling file).

## 5. Tests added (8 new files, 110 new test cases)

| File                                  | Cases | Covers                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/zenitsu-hangup.test.ts`        | 13    | All required phrasings + negatives, trailing-goodbye scoping, detect-before-generation ordering, RPC→read-back→`ended:true` ordering, honest failure paths, goodbye-before-end, session scoping, browser `endCall` (silence-before-fetch, `response.ok`, retry, re-arm, failure tail never claims ended, dedupe)                                              |
| `tests/zenitsu-clock.test.ts`         | 13    | UTC→Lagos, midnight/month/year transitions, fixed UTC+1 Jan+Jul, human-readable parts, per-turn `clockPromptBlock(now())` freshness, no cached clock, tool registration chat+call, all seven fields                                                                                                                                                           |
| `tests/zenitsu-catalogue.test.ts`     | 11    | Exact totals ≠ page length, `more` flags incl. past-the-end, active filter reaches SQL, missing fields omitted, DB error = failure (no totals), empty = labelled zero, search sanitisation, own-tables-only (no supplier/import), registration both surfaces, `catalog_summary` exactness                                                                     |
| `tests/zenitsu-evidence.test.ts`      | 7     | Full mapping coverage, never-invent rules, call-surface filtering, server-side injection, failed-vs-successful reads stay independent, structured result fields preserved, failure never smuggles zeroed totals                                                                                                                                               |
| `tests/ai-task-compatibility.test.ts` | 18    | Bolt fixture (classification ✓ / conversation ✗), chain exclusion, route defaults/gates/responses, behavioural strict vs non-strict gateway runs, propagation through converse/chat/call, indicator rendering, strict persistence                                                                                                                             |
| `tests/ai-management.test.ts`         | 14    | Nav entry, admin gate, four honest statuses + no fabricated error, booleans-only key reporting, assignment+strict, page wiring (test/save/revert/task), conversation-only selector, unsupported labels, no secrets client-side, responsiveness incl. ≥11px fonts, read-only test call                                                                         |
| `tests/ai-usage-analytics.test.ts`    | 17    | Aggregation maths/groups/empty=zeroes/fallback n/a vs zero/recent ordering, read-only route, SQL-pushed filters, caps, column-missing degradation, token-unavailable note, gateway/sink/migration field agreement, UI honest labels                                                                                                                           |
| `tests/zenitsu-knowledge.test.ts`     | 17    | Transition matrix, input validation, approved-only SQL + sanitised tokens, renderer defence + truncation, empty selection, failing read → `""`, instruction guards, refused publish writes only its failure audit, rollback through same path, route gating/auditing, customer-message write-path absence, settings version hook, migration tables/checks/RLS |

## 6. Tests executed + actual results

- **Full verify chain**: `npm run verify` (`check:sw && format:check && lint && typecheck && test && build`) → **`VERIFY_EXIT=0`**
  - Tests: **1,118 pass / 0 fail** (includes all pre-existing suites; none deleted or weakened — two expectations were _extended_ to include the new nav items, which the structure tests exist to pin)
  - Lint: **0 errors, 0 warnings** · Format: clean · Typecheck: clean
  - Build: **Compiled successfully in 27.5s**
- New-brief suites re-run standalone: **110/110 pass**
- Security verification pass: admin/service-role client only in server files; no `process.env`/key names in new client pages; every new route gated (`requireAdmin`/`isAuthorizedAdmin`); audits written; no `disable row level security` anywhere; no vector extension introduced.

## 7. Models/providers verified

- Registry is the single eligibility source (`isEligible`): free+enabled = **NVIDIA `nemotron-3.5-lightning-30b-a3b`** (conversation-capable), **NVIDIA `nemotron-3.5-bolt-e4b`** (product_copy/classification/translation only — the pinned defect fixture), **`openrouter/free`**, **Gemini flash-lite**; **Groq `llama-3.3-70b` disabled**; paid models require exact env `NEXTVO_AI_ALLOW_PAID=true` + non-sensitive task.
- Verified by test: bolt eligible for `classification`, **ineligible for `conversation`**, absent from the conversation chain; lightning present; unavailable-provider and paid gates hold.
- Strict mode behaviour verified with real `generate()` runs (no network needed — fails before any provider call): `strict_model_unavailable` + reason + "No other model was tried"; non-strict keeps the safe chain.

## 8. Provider configuration still required (owner action, never in chat)

- **Vercel environment** (project `nextvo-admin`): `NVIDIA_API_KEY`, `OPENROUTER_API_KEY` / `GEMINI_API_KEY` (as applicable), `FISH_API_KEY` + `FISH_VOICE_ID_ZENITSU` (call audio), `TAVILY_API_KEY` (web research), `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY` (server-side only), `NEXTVO_AI_ALLOW_PAID` **unset** (free-only protection). Change keys only in Vercel env settings — the dashboard intentionally cannot edit or display them.
- **Migrations**: apply `20261211130000_nextvo_ai_usage_observability.sql` and `20261211140000_nextvo_zenitsu_knowledge.sql` with explicit permission **before** relying on fallback analytics or the knowledge features.
- No new secrets were requested, printed, or stored anywhere by this work.

## 9. Incomplete features + why

| Item                                                                                        | Status & reason                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fine-tuning / training jobs                                                                 | **Unsupported by design** — no configured provider exposes a job from this app; shown as unsupported on both the control centre and knowledge page; no fake jobs, no weight-change claims                                    |
| Token usage metrics                                                                         | **Unavailable, labelled** — current provider responses are not parsed for usage; reported as "not captured", never as zero                                                                                                   |
| Fallback frequency & requested-model analytics                                              | **Code ready, data pending migration** — reads `fallback_used`/`requested_model` when present, else `fallback_available: false` ("n/a, not zero") until the observability migration is applied                               |
| Tool-call success / clock / hangup / catalogue success rates as analytics metrics           | **Not in `nextvo_ai_usage`** (it logs provider attempts, not per-turn tool outcomes) — covered by dedicated tests instead; adding a per-turn tool log would need another migration + write path (deferred rather than faked) |
| Provider status "Error"                                                                     | **Not shown** — only the four states configuration can honestly prove; an "error" state needs a live failing check that does not exist yet                                                                                   |
| Fish Audio / Tavily / Paystack / FCM live E2E, rendered device tests, live cron observation | **Blocked in sandbox** (no keys used from sandbox, no browser, no deploys) — carried over from the baseline; labelled honestly, not claimed                                                                                  |
| Vector/embedding retrieval                                                                  | **Not used** — no vector extension exists in this schema; structured ILIKE retrieval over approved rows instead (no new paid dependency)                                                                                     |

## 10. Exact self-hangup test steps

1. Start a call: **Zenitsu → Call Zenitsu → Start call** (mic permission granted).
2. Say or type: **"End the call."** (also try: "Hang up", "Disconnect now", "Goodbye, end the call", "Zenitsu, terminate this call", "That's all for now, end the call").
3. **Expected**: reply "Goodbye — the call has ended."; state → **Call ended**; mic/playback stop immediately; transcript keeps the goodbye; DB `nextvo_call_sessions.ended_at` set with reason `owner` (read back by the server _before_ `ended: true` is returned — no AI generation runs for that turn).
4. Negative check: during a call ask **"What does the end call button do?"** → must **not** hang up.
5. Failure path: stop the network, press **End call** → UI must show the failure ("The server refused… / The network failed…"), stay out of the ended state, mic off, End call re-armed for retry — never a fake "Call ended".
6. Duplicate: double-tap End call → exactly one PATCH in flight (`endedRef` guard).
7. Automated: `npx tsx --test tests/zenitsu-hangup.test.ts` (13/13).

## 11. Exact clock test steps

1. In **Zenitsu Chat**, ask **"What time and date is it right now?"** → answer must match your device's Lagos time (UTC+1) to the minute, including weekday.
2. Ask **"Is it morning, afternoon or evening?"** → must agree with the Lagos hour injected that turn.
3. Ask **"What is tomorrow's date?"** → must be today's Lagos date + 1 (correct across midnight/month/year — ask near 00:00 Lagos to see the date roll).
4. Ask the same question twice several minutes apart → times differ (fresh per turn, not cached).
5. On a **voice call**, ask "What time is it?" → same Lagos-correct answer (clock injected in call turns too).
6. Automated: `npx tsx --test tests/zenitsu-clock.test.ts` (13/13 — includes midnight, month and year transitions, UTC conversions, per-turn freshness).

## 12. Exact catalogue test steps

1. Ask **"List our products with prices and stock."** → answers come from `list_catalog_products`: real names/prices/stock only; mention of pagination when more pages exist ("page 1 of N — ask for the next page").
2. Ask **"How many products do we have?"** → `catalog_summary` exact counts (total/active/inactive) with the "not sales" note.
3. Ask **"Show only inactive products"** / search by name → filter/search reflected in results and totals note.
4. Supplier separation: after a supplier research run, ask **"How many products do we have?"** → supplier discoveries must **not** be counted; ask about supplier prices → those never appear as store figures.
5. Failure honesty: with Supabase unreachable (or an invalid filter path), ask a product question → Zenitsu must say it could **not read** the data — never a number, never "zero" presented as a reading.
6. Automated: `npx tsx --test tests/zenitsu-catalogue.test.ts` (11/11) + `tests/zenitsu-evidence.test.ts` (7/7).

## 13. Exact model-change steps

1. **Admin Dashboard → AI Management** (nav "AI Management") → **Zenitsu AI Control Centre**.
2. Check **Providers**: status pills reflect real key presence (Connected = key + runnable model; Missing config = no key server-side; Disabled = registry-disabled; Unavailable = no runnable model). No key values anywhere.
3. **Primary model** → pick a conversation-eligible model → server tests it **on the conversation task** and saves only if green; an incompatible model is refused with the reason and the tasks it _is_ good for.
4. Toggle **Strict mode** (selected model only, visible failure, no silent substitution) or leave automatic fallback (default).
5. **Playground**: pick provider/model/task + message → **Run test** → see success/failure, latency, reply excerpt, per-task support; run a second slot to compare A vs B. Tests are tool-free completions (cannot publish/purchase/pay/modify).
6. Watch the chat/call indicator after your next message: **"Zenitsu is currently using: Provider — Model"**, plus "fallback used" and "your saved model was not used: …" when applicable.
7. Automated: `npx tsx --test tests/ai-task-compatibility.test.ts` (18/18) + `tests/ai-management.test.ts` (14/14).

## 14. Exact knowledge-teaching steps

1. **Nav → Zenitsu Knowledge** ("Teach Zenitsu").
2. **Knowledge Base** → fill category/title/content → **Create draft** → entry appears as _Draft_ (not live).
3. **Pending approval → Approved** via the status buttons (workflow enforced: draft → pending → approved; illegal jumps refused with the allowed list).
4. Ask the related question in chat → the approved entry is retrieved (token-matched, capped, labelled as owner-approved guidance, never as a database figure). Draft/pending/archived entries never appear.
5. **Teach Zenitsu tab** → question + preferred answer + why → create → approve → ask the question: the example steers the answer and is available for regression checking.
6. **System instructions tab** → **Save as draft** (production unchanged) → **Publish now** (live immediately, version recorded) → **Roll back to this** on any older version to restore it. Empty/oversized text is refused before any write; the settings-page save also records a version when the text changes.
7. Check audit: every create/update/transition/publish/rollback writes `nextvo_zenitsu_audit` (who/what/outcome).
8. Automated: `npx tsx --test tests/zenitsu-knowledge.test.ts` (17/17).

## 15. Branch name + PR link

- **Branch**: `arena/4b541220-nextvo-admin` (all work committed and pushed; working tree clean)
- **PR #33** (baseline upgrade from the previous task): https://github.com/AKIRA14-sys/nextvo-admin/pull/33 — **merged by the owner**; it contains the upgrade baseline only (through `9c7ba9e`).
- **This brief's work** = the 9 commits after that merge (38 files, +5,210/−39, head `1fc3e96`+), pushed on the same branch and **not merged** — a follow-up PR from this branch to `main` carries it for owner review: **PR #34**: https://github.com/AKIRA14-sys/nextvo-admin/pull/34
- Standing rules honoured: no merge by the agent, no deployment, no production migration applied, no secrets requested or exposed, no storefront/Android changes, no fabricated data, no silent model substitution.

---

_Verification: `npm run verify` → exit 0 · 1,118/1,118 tests · lint 0/0 · format clean · build compiled (27.5s)._
