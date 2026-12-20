# Zenitsu master repair — Phase 1 inspection, dependency map and gap analysis

**Date:** 2026-12-11 · **Branch:** `arena/4b541220-nextvo-admin` @ `eeea8d0` · **Suite:** 1214/1214 (CI green on PR #35)

This is the audit the master brief requires before any implementation. Everything below
was read from the repository at the commit above, or from a test that exercises it. The
word **verified** means "a test in the suite proves this behaviour"; it never means "seen
running against production".

### What could and could not be inspected

| Surface | Status |
| --- | --- |
| Admin repository (code, migrations, tests, docs) | Fully inspected |
| Live Supabase project (schema, applied migrations, RLS as deployed) | **Cannot inspect** — no database credentials in this environment and none may be requested. Schema knowledge = migrations + PGlite harness only. |
| Storefront repository | Read-only clone possible (github.com); no modification permitted |
| Android repository | Read-only reference clone exists at `.ref/zenitsu-android/`; modification is a phase-2 decision (standing constraint from the previous brief said do not modify it; this brief orders Android integration after the Admin phase) |
| Live providers (NVIDIA/Gemini/OpenRouter/Fish Audio/FCM/WhatsApp) | **Cannot call** — no provider credentials in the sandbox; every "works live" claim stays blocked until the owner runs it |
| Browser/device E2E (calls, greeting audio, notifications) | **No browser or device in the sandbox** — source-contract tests only, honestly labelled |

---

## 1. Dependency map (what actually exists)

```
Browser (admin PWA)                     Server (Next.js route handlers)              Supabase (shared project)
──────────────────                      ───────────────────────────────              ────────────────────────
zenitsu chat page ──SSE──▶ /api/zenitsu/chat ──┐
zenitsu call console ─────▶ /api/zenitsu/call/turn ─┤─▶ conversation.ts (ONE engine:  ──▶ conversations / turns
  (CallConsole.tsx,        /api/zenitsu/call/ring     runZenitsuTurn + converse)       nextvo_zenitsu_events
   recognition via          /api/zenitsu/call/dispatch   ├─ agent.ts (identity, "sir",   nextvo_call_sessions
   browser SpeechRecognition)                            │   permission blocks)          call turns (append-only)
 mobile app ─────────────▶ /api/mobile/* (auth,           ├─ knowledge.ts (approved-only)
   (FCM data messages)      calls, chat, settings,        ├─ instructions.ts (published)
                            devices, test-push)           ├─ memory.ts / history.ts (ownership RPC)
                                                           ├─ tools.ts + supplier-tools + preorder-tools
                                                           └─ evidenceProtocol (question→required evidence)
                                                                  │
                                                          gateway.ts (generate / generateStream)
                                                          ├─ registry.ts (7 tasks, 4 providers, free-only rule)
                                                          ├─ providers: nvidia · gemini · openai-compatible(OpenRouter/Groq)
                                                          ├─ fallback chain, per-attempt timeout, retries, latency
                                                          └─ usage.ts → supabaseSink (per-call log, budgets)
                                                                  │
Crons (vercel.json, UTC): low-stock06 · briefing morning06 · briefing evening19 · event-calls05 · preorder-transit6*/5 · preorder-admin08
Event path: publication trigger → nextvo_zenitsu_events → event-calls dispatch → ring (SQL fn) → FCM data message → IncomingCallHost → adopt/answer
WhatsApp path: gate → whatsapp.ts → record (transactional + pre-order kinds, quiet hours/caps in nextvo_notification_rules)
```

**Shared-brain conclusion (brief §1.2):** chat and voice already call the *same*
`conversation.ts` engine with the same instructions, knowledge, tools, permissions and
history. There is no second prompt anywhere — `tests/zenitsu-personality.test.ts` fails
if identity text appears outside `agent.ts`.

---

## 2. Requirement-by-requirement status (Admin scope)

Legend: **V** verified by a named test · **P** partial (gap noted) · **G** gap · **B** blocked (environment/owner)

### Part 1 — Intelligence, brain, accuracy, model management

| Req | Status | Evidence |
| --- | --- | --- |
| 1.1 Full audit before changes | **V** | this document |
| 1.2 One shared brain (chat = voice) | **V** | `chat/route.ts` → `converse`, `call/turn/route.ts` → `runZenitsuTurn`, same file; `zenitsu-call-voice.test.ts` |
| 1.3 Jarvis personality, owner from config, no false action claims | **V** | `agent.ts` (identity once, "sir" once per reply, ROUTINE vs APPROVAL_REQUIRED), `zenitsu-personality.test.ts`, execution.ts action-state ladder |
| 1.4 No invented figures/products | **V** | `zenitsu-no-fake-data.test.ts`, `zenitsu-data-integrity.test.ts`, money tools return `{known:false,reason}` not 0 |
| 1.4 Evidence validation is question-specific | **V** | `evidenceProtocol(allowed)` maps question types → required evidence; "a successful call to an unrelated tool validates nothing"; `zenitsu-evidence.test.ts` |
| 1.4 Catalogue retrieval w/ pagination, filters, counts | **V** | `list_catalog_products` tool (exact totals, pagination, active/inactive, description/image); `zenitsu-catalogue.test.ts` |
| 1.4 External vs NEXTVO vs confirmed-match separation | **V** | `search_web_products` (research_id, never products) + `match_researched_products`; supplier-intelligence tests |
| 1.5 Providers NVIDIA/Gemini/Groq/OpenRouter | **V** | `registry.ts` + `providers/` (Groq adapter present, **disabled by policy** — no verified free endpoint; correct per standing no-paid rule) |
| 1.5 Add/select/assign models, test connectivity+response, latency, fallback activity, active model | **V** | `/api/ai/management` + `/api/ai/models` (test/save/revert), `ai-management/page.tsx` (per-task eligibility, latency, `fallbacks`, `avg_latency_ms`), `ai-management.test.ts` |
| 1.5 Model test uses the production task | **V** | models route: test defaults to `conversation` — "testing any lighter task proved nothing"; `ai-task-compatibility.test.ts` |
| 1.5 Runtime uses selected model; substitution recorded | **V** | gateway `preferred` first, `fallbackUsed` in usage rows, shown in UI; `ai-gateway.test.ts` |
| 1.5 Secrets server-side only | **V** | keys read in gateway from server env; `permissions-policy`/secret-scan tests |
| 1.5 Timeouts/retries/fallback/streaming/cancellation/error classes/latency/usage | **V** | `gateway.ts` (per-attempt timeout, retryable classification, `generateStream` with mid-flight fallback), `usage.ts`, `zenitsu-parallel-streaming.test.ts` |
| 1.6 DB lookup not required for ordinary chat | **V** | tools are opt-in per reply; failed optional tool does not kill the reply (evidence/tool protocol) — `ai-failure-modes.test.ts`, `zenitsu-chat-route.test.ts` |
| 1.7 Current date/time, Lagos timezone | **V** | `clock.ts`/`dates.ts` (server-side, Africa/Lagos, no hardcoded date), `zenitsu-clock.test.ts` |
| 1.8 Knowledge CRUD, approval, revisions recorded, categories, examples, instructions | **V** | `knowledge.ts` (draft→pending→approved→archived enforced, approved-only retrieval, revisions table, teach examples), `zenitsu-knowledge.test.ts`, knowledge page |
| 1.8 Show revisions / who changed / who approved in the UI | **G** | revisions are written but **no API/UI lists them** |
| 1.8 Test how approved knowledge affects responses | **G** | no preview/test capability anywhere in knowledge route/page |
| 1.8 Honest framing (knowledge ≠ fine-tuning) | **V** | docs/page wording; no retraining claims |
| 1.9 Persistent, searchable, owned conversations; call/chat separation | **V** | `history.ts` (ownership-checked RPC, search, archive), conversations routes, separate call history + export; `zenitsu-history.test.ts` |
| 1.9 No duplicates on network retry | **P** | chat route has **no idempotency key** — a client retry can append a duplicate user turn. (Turn append is transactional, but nothing dedupes a re-sent request.) |

### Part 2 — Voice, calls, proactive behaviour

| Req | Status | Evidence |
| --- | --- | --- |
| 2.1 Call root causes (connecting stuck, start failures, text-not-speech) | **V** | `zenitsu-call-fixes.test.ts`, `zenitsu-call.test.ts`, `ZENITSU_INCOMING_CALL_FIX_REPORT.md`; TTS failure returns `voice:{generated:false,reason}` and keeps the text |
| 2.2 **Automatic greeting on owner-started call** | **G** | `CallConsole.startCall` goes straight to `listening` — comment says opening line exists *only* for Zenitsu-originated calls. Brief requires a greeting on every successful connection, **generated by the AI**, with owner identity + local time, spoken once. Event calls' `opening_message` is SQL-composed from real event facts (honest, but not AI-generated). |
| 2.3 Continuous loop, no repeated mic presses | **V** | auto `startRecognition` on connect, re-arm after each turn, `call-recognition.test.ts` |
| 2.4 Interrupt while speaking | **V** | `call-audio.test.ts` (playback cancel), recognition restart on speech |
| 2.5 Fish Audio: auth, voice id validation, honest failure, no invented id | **V** | `fish.ts` (classified failures, `describeKeyShape`, no default voice id, free-model pinning), `fish-voice.test.ts`. **Live send B** (no FISH_API_KEY here). |
| 2.5 TTS failure ≠ conversation failure | **V** | call turn stores text first, then attempts TTS; reason surfaces to UI |
| 2.6 Call interface (status, incoming screen, answer/decline, duration, indicators, mute, transcript) | **V** | `CallConsole.tsx` + `IncomingCallHost.tsx` + call page states (`ringing/connecting/connected/listening/speaking/processing/failed/ended`), `zenitsu-call-voice.test.ts` |
| 2.7 Deterministic self-hangup | **V** | `hangup.ts` intent detection + `nextvo_call_end` idempotent RPC, `HANGUP_GOODBYE`, backend-confirm-before-UI, `zenitsu-hangup.test.ts`, `call-fixes` |
| 2.8 Call history + admin analytics from real records | **V** | `/api/zenitsu/call/history` + export + `/zenitsu/call/history` page; `zenitsu-call-history.test.ts`; no invented stats |
| 2.9 Task announcements from real backend events | **V** | chat SSE `tool` rounds (`onToolRound`) + execution state ladder (proposed→…→completed/failed); no pre-announcements |
| 2.10 Proactive call invitation lifecycle | **V** | events→dispatch→ring→FCM→adopt; statuses `ringing/connecting/active/ended/failed/declined/missed`, expiry sweep, `zenitsu-event-calls.test.ts`, `ZENITSU_EVENT_CALLS.md` |
| 2.10 Push ≠ call; no mic before answer | **V** | `adoptIncoming` only reads session; mic opens after answer; test coverage in mobile/call tests |
| 2.11 Calling policy data (enable, quiet hours, max/day, ring seconds) | **V** | `nextvo_zenitsu_call_preferences` (max_calls_per_day 1–20) + rules quiet hours; enforced **in SQL** at ring time (day_cap/quiet/disabled/dedup/rate); `/api/mobile/settings` PATCH |
| 2.11 **Owner-manageable briefing times** | **G** | briefing schedules are fixed UTC cron hours (`0 6`, `0 19`); route doc says "changing means editing vercel.json". No setting for morning/evening time. |
| 2.11 Morning/evening briefings, no fake summaries | **V** | `briefing.ts` + cron route + `zenitsu-briefing.test.ts` (briefing = verified facts only) |
| 2.12 FCM audit (token, send, invalid-token, ownership, test that reports truth) | **V** | `fcm.ts` (v1 API, OAuth from service account, cached token), `devices` + `test-push` routes reporting actual `PushResultStatus` (`sent/invalid_token/failed`), `mobile-test-push.test.ts`. **Live delivery B** (needs real device + Firebase env). |

### Part 3 — Business operations, search, suppliers, pre-orders

| Req | Status | Evidence |
| --- | --- | --- |
| 3.1 Modular search adapters/normalisation/dedup/attribution/logging | **V** | `server/search/tavily.ts` (honest unconfigured state), `suppliers/{types,http,normalise,matching,service}.ts`, `safe-remote-fetch`, `zenitsu-supplier-intelligence.test.ts` |
| 3.2 Supplier crawling (ebizan, international, Ibadan priority) | **V** | `suppliers/ebizan.ts`, `international.ts`, `priority.ts`, `/api/suppliers/*`, source+time on every observation |
| 3.3 Source permission respect (no bypass, per-source disable) | **V** | `safe-remote-fetch` + service-level enable/disable, robots/UA/pacing documented in supplier docs |
| 3.4 Import review queue → explicit approval → publish via existing system | **V** | `/api/product-import-reviews` + existing import→editor→publish flow, `import-flow.test.ts`; never auto-publish, never auto-price |
| 3.5 Supplier intelligence verified-vs-unverified | **V** | matching/priority with confidence + `last_verified_at`, supplier intelligence report docs |
| 3.6 Publication notifications + optional call invitation | **V** | publication capture → events → notification + event-call dispatch (cron), no draft events, dedup in DB |
| 3.7 Pre-order awareness (tools) | **V** | `preorder-tools.ts` (4 read-only tools), brief §3.7 objects verified by `db-preorder-*` tests |
| 3.7 **Migration application claim** | **B** | brief says the 4 pre-order migrations "were previously applied successfully". **This session's verified fact: they exist as files and pass in the PGlite harness only — application to the live project has never been observed from here.** Owner must verify/apply; `docs/PREORDER_DELIVERY_REPORT.md` §2 |
| 3.7 **Storefront `014_preorder_storefront_adapter.sql` reconciliation** | **G** | not yet inspected; storefront repo must be cloned read-only and the adapter compared column-for-column with the Admin schema before anything is applied anywhere |
| 3.7 Customer notifications use existing scheduler | **V** | pre-order kinds ride `nextvo_notification_rules`/gate/record — no second scheduler |
| 3.7 No fabricated tracking / no supplier-order claims | **V** | tracking only via admin RPC; templates refuse missing facts (`preorder-notifications` tests) |

### Parts 5–8 — Permissions, scheduling, UI, security (Admin)

| Req | Status | Evidence |
| --- | --- | --- |
| 5.1 ROUTINE-ONLY permission preference | **V** | `agent.ts` ROUTINE_ACTIONS vs APPROVAL_REQUIRED_ACTIONS; approval centre + `execution.ts` refuses unapproved execution; `zenitsu-execution.test.ts` |
| 5.2 Server-side enforcement (not prompt-only) | **V** | `guard.ts` + SECURITY DEFINER checks + `decide_approval` refuses server-side callers (delivery doc test evidence) |
| 5.3 Honest action reporting | **V** | state ladder, `zenitsu-execution.test.ts` |
| 6.1 Idempotent scheduled jobs, execution records | **V** | event processing rows, gate dedup keys (`lagos_day`), webhook idempotent claim, cron tests |
| 6.2 Task observability | **V** | `/api/ai/usage` + analytics by task (attempts/successes/latency/fallback), recent-with-fallback list |
| 6.3 Error recovery, no concealed errors | **V** | classified failures surfaced with reasons; `ai-failure-modes.test.ts` |
| 7 Responsive mobile+desktop admin | **V** (ongoing) | responsive classes throughout; no browser here to render-test — static only |
| 8.1–8.4 Migration safety, RLS, shared Supabase | **V** | additive migrations, RLS asserted per table in harness, no duplicate stores |

### Part 4 — Android (phase 2, not started this phase)

Blocked pending owner decision (see questions): the previous brief prohibited modifying
`zenitsu-android-`; this brief orders it after the Admin phase. Backend contract already
exists: `docs/ZENITSU_ANDROID_BACKEND.md`, `/api/mobile/*` (auth, chat, calls, ring,
devices, approvals, settings, diagnostics, speak), FCM data messages, shared
conversation/call history tables.

---

## 3. Confirmed gap list → implementation plan

| # | Gap | Brief | Planned work |
| --- | --- | --- | --- |
| **G1** ✅ done | Owner-started calls had no automatic greeting | 2.2 | Add a greeting step to the call start path: generated through the real brain (conversation engine, conversation task, owner identity + Africa/Lagos time), spoken via the existing TTS path **before** the recogniser opens, exactly once per connection (guarded across reconnects), with honest `generated:false` fallback if TTS is unconfigured. ✅ implemented: `greeting.ts` + `/api/zenitsu/call/greeting` (idempotent by transcript: empty→generate, stored server greeting→replay, owner-spoke→skip) + CallConsole plays it before the mic opens; `tests/zenitsu-call-greeting.test.ts` 10/10. |
| **G2** | No chat idempotency on retry | 1.9 | Client-supplied turn key (uuid) stored with the message; duplicate key → return the existing turn instead of appending. Server-side, validated, tested. |
| **G3** | Knowledge revisions not visible | 1.8 | Read-only `revisions` action on `/api/zenitsu/knowledge` (approved-admin only, who/when/what diff summary) + revisions viewer in the knowledge page. |
| **G4** | Cannot test knowledge effect | 1.8 | `preview` action: renders the exact approved-knowledge block that a given query would load (no model call, no fabrication) — lets the owner verify retrieval without pretending to retrain. |
| **G5** | Briefing times not owner-configurable | 2.11 | Store morning/evening Lagos hour in call-preferences/notification rules; move briefing crons to an hourly tick that fires only when due, idempotent per Lagos day (existing gate `lagos_day` already prevents double-send). Settings UI control. |
| **G6** | Storefront `014_preorder_storefront_adapter.sql` unreconciled | 3.7 | Read-only clone of storefront repo; column-by-column comparison against Admin `nextvo_order_item_fulfilment` + `fulfilment_type` values (lowercase vs uppercase issue); write reconciliation verdict into `STOREFRONT_CONTRACT.md` §8. **No storefront file changed.** |
| **G7** | (Phase 2) Android integration | Part 4 | Pending owner decision — see questions. |

**Not gaps (explicitly rejected as such):** a "reasoning"/"voice" task category (the
brief says *possible* categories; the runtime's 7 tasks already cover the work and the
selector/runtime mismatch was fixed and tested); a second STT provider (paid → needs
approval; browser recognition is the honest current design); enabling Groq (no verified
free endpoint — standing no-paid rule).

## 4. Blocked items (owner action, will be listed again in the delivery report)

1. Apply/verify the 4 pre-order migrations (and all Zenitsu migrations) on the live Supabase project — **never done from here**.
2. Set env: `CRON_SECRET`, `FISH_API_KEY` + `FISH_VOICE_ID_ZENITSU`, WhatsApp, `FIREBASE_SERVICE_ACCOUNT_JSON`, provider keys — without them crons/TTS/push/WhatsApp are honestly inert.
3. Live provider tests (Fish Audio speak, FCM to a real device, Vercel cron firing, Paystack) — no credentials/devices here.
4. Rendered/E2E/mobile UI tests — no browser in this environment.
5. Storefront `/pay` and checkout acknowledgement work — storefront repo is read-only for this project.
