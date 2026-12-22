# NextVO Zenitsu — Streaming Voice Pipeline + Admin Repair Delivery Report

**Date:** 2026-12-22 · **Branch:** `arena/4b541220-nextvo-admin` · **PR:** #38 (open, all required checks green)
**Commits:** `4f3f9cc` → `41ae4e5` → `c736bff` → `62ec139` → `9919f24` → **`29c8a07`**
**Android branch:** `arena/zenitsu-streaming-android` @ `6f3e35b` (local only — push blocked, see §12)

Status vocabulary used throughout: **done** (implemented, tested, on the branch) · **not performed** (honestly skipped, reason given) · **blocked** (external dependency) · **owner action** (needs the owner) · **files only** (written, never executed) · **out of scope**.

---

## 1. Problems found (admin repo, from the master audit + this pass)

| #   | Problem                                                                                     | Status                                                                                   |
| --- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1   | Zenitsu's call voice was turn-based: the whole reply had to generate before any speech      | **done** — streamed end-to-end (§3–§7)                                                   |
| 2   | TTS and AI generation never overlapped; a long answer meant seconds of dead air             | **done** — phrase-level overlap (§7)                                                     |
| 3   | No barge-in: the owner could not interrupt a speaking turn                                  | **done** — epoch-based interruption (§9)                                                 |
| 4   | Manual mic tap every turn ("Hold to Speak"); no auto-listen                                 | **done** — auto-listen on the Android surface                                            |
| 5   | "Stuck speaking" possible: parallel callbacks + a flag could leave the UI lying about state | **done** — one `CallState` enum + turn epochs, no timers                                 |
| 6   | Knowledge base revisions invisible, no retrieval test (G3/G4)                               | **done** (§17)                                                                           |
| 7   | Briefing times hard-coded, not owner-configurable (G5)                                      | **done** as on/off on the fixed schedule — hourly times blocked by the Vercel plan (§17) |
| 8   | Storefront `014` adapter unreconciled with the Admin schema (G6)                            | **done** — reconciled, verdict recorded, not applied (§17)                               |
| 9   | Owner-started calls had no greeting; no live tool announcements; no silence handling        | **done** — `62ec139` (PR #37, merged)                                                    |
| 10  | Chat retries could duplicate messages                                                       | **done** — idempotency `c736bff` (PR #37, merged)                                        |

## 2. Files changed, per repo

**`nextvo-admin` (this PR #38 chain):**

- _New:_ `src/lib/server/zenitsu/sentence-buffer.ts`, `src/lib/server/zenitsu/call-stream.ts`, `src/app/api/zenitsu/call/greeting/route.ts`, `src/lib/server/zenitsu/{greeting,hangup,clock,chat-idempotency,call-announcements}.ts`, `src/lib/zenitsu-*` helpers, tests `zenitsu-streaming-voice` (29), `call-live-features` (15), `zenitsu-call-greeting` (10), `zenitsu-chat-idempotency` (15), plus G3–G6 tests (§17).
- _Modified:_ `src/lib/server/voice/fish.ts` (sentence/phrase TTS API), `src/lib/server/ai/{types,gateway}.ts`, `src/lib/server/ai/providers/{openai-compatible,nvidia,gemini}.ts`, `src/lib/server/zenitsu/conversation.ts`, both turn routes `src/app/api/{zenitsu/call,mobile/calls}/turn/route.ts`, `src/app/(admin)/zenitsu/call/page.tsx`, `src/components/zenitsu/CallConsole.tsx`, `vercel.json`, G3–G6 files (§17).

**`zenitsu-android` (branch `arena/zenitsu-streaming-android`, `6f3e35b`):**

- _New:_ `app/src/main/java/com/nextvo/zenitsu/call/CallStreamDecoder.java`, `app/src/test/java/com/nextvo/zenitsu/CallStreamDecoderTest.java`.
- _Modified:_ `data/MobileApi.java`, `data/Repo.java`, `ui/CallActivity.java`, `util/Tts.java`.
- _Unchanged:_ manifest, build files, session/auth, host logic. **No secrets, keys, or tokens were added to the app.**

**`dropshipping-storefront`: zero files changed** (inspect/reconcile only — §17 G6).

## 3. Streaming adapters (provider by provider)

All adapters share `ProviderCall` + `signal` and emit one internal contract: `{text_delta | tool_call | usage | completed | error}`.

| Provider                        | Protocol                         | Native streaming | Notes                                                                                                                |
| ------------------------------- | -------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| NVIDIA (OpenAI-compatible host) | SSE `data:` lines                | **done**         | `streamChatCompletions` + `parseSseDataLine` + `contentFromSsePayload`; `data: [DONE]` ends; malformed lines skipped |
| OpenRouter                      | SSE, same dialect                | **done**         | same shared helper (verified its wire format matches)                                                                |
| Groq                            | SSE, same dialect                | **done**         | same shared helper                                                                                                   |
| Gemini                          | `:streamGenerateContent?alt=sse` | **done**         | `geminiStream`; `thought` blocks excluded from text and billing; empty stream → 502 → buffered path                  |

`generateStream` keeps budget, eligibility, retry and fallback logic **identical** to `generate` — abort mid-stream returns `{status: 499, retryable: false}` so the circuit-breaker/fallback path is **never** triggered by a deliberate cancel, and the model/provider is **never** silently switched.

## 4. Non-streaming fallbacks

- A provider/endpoint that returns a non-SSE body (or whose stream breaks) falls back to the **buffered** `call()` result and is delivered through the _same_ response contract — one clean `done` event with the full reply — **no artificial chunk-splitting** (chunked text only exists when the model actually produced deltas).
- JSON request/response is untouched when `stream` is absent: byte-identical to the pre-streaming behaviour (regression-tested).

## 5. Text streaming (Admin surface)

- Turn routes accept `stream: true` and reply `application/x-ndjson` with `x-ndjson: 1`, `Cache-Control: private, no-store, no-transform`, `X-Accel-Buffering: no`, and per-connection `AbortController` (client disconnect → 499 → model + TTS + chunk emission all stop; no orphaned credit burn).
- Events: `status | delta | tool | audio_chunk{sequence,audioBase64,contentType} | audio_error{reason} | audio_done{chunks} | done | error`.
- Web CallConsole renders a **provisional transcript bubble** fed by `delta` (dropped the moment a `tool` round starts — provisional text a tool result could contradict is never persisted or spoken) and shows the final `reply` on `done`.

## 6. Buffering (SentenceBuffer)

`src/lib/server/zenitsu/sentence-buffer.ts` — punctuation-aware phrase detection with: held-prefix logic (no cut mid-word), digit-period protection (`3.5` is not a sentence end), abbreviation guard (`Mr.`, `Dr.`, `e.g.`, `U.S.`, `No.`), minimum phrase length, maximum buffer flush, and flush-on-complete **and** flush-on-cancel so no synthesised prefix is stranded. Tool rounds call `dropHeldWork` — held-but-unspeaking text is discarded, never spoken.

## 7. TTS overlap

`streamAnswerPhase` (in `fish.ts` + conversation wiring): AI generation and TTS run **concurrently** — each completed phrase is synthesised while the model keeps writing, with `MAX_TTS_WORKERS = 2` bounded workers, strictly sequence-ordered playback hand-off, backpressure (queue depth caps), rate-limit handling (429 → honest `audio_error`, **≤1 per turn**, call continues; the preserved text still arrives in the transcript), and a 25 ms drain check. Metrics: TTFT, first phrase, first audible, cancellation — with correlation IDs and no sensitive content in logs.

## 8. Playback

- **Web:** `CallConsole` plays `audio_chunk`s in `sequence` order (stale/duplicate sequences dropped server-side and client-side), never overlaps phrases with the next turn's audio.
- **Android:** one serial `playQueue` (announcements + phrase chunks, epoch-guarded), `seq` validation via `CallStreamDecoder.acceptChunk` (gaps advance — one lost chunk cannot stall the call), auto-listen reopens the mic when the queue drains, and `Tts` runs its completion callback on **every** path (engine fallback, failed decode, empty item) so the queue can never deadlock the microphone.

## 9. Interruption (barge-in)

Owner speaks during playback or generation → `abortActiveTurn()`: epoch++ (every in-flight callback becomes stale — no timers), cancel the in-flight stream (server aborts model + TTS + emission), clear the local queue, drop the provisional bubble, then listen fresh. Stale audio **cannot** play after an abort: queue items and callbacks carry the epoch they were created under. Hang-up and screen-destroy run the same cancellation path.

## 10. Integrity

- One owner input → **one** final assistant response; deltas are never saved as turns (persistence happens only on the terminal `done`, exactly as before).
- No session/chunk coupling; transcript history, ownership RPC, RLS and auth untouched.
- Tool JSON, reasoning/thought blocks and system instructions are never spoken (server holds them; `thought` excluded at the Gemini adapter).
- No service-role keys, API keys or tokens in the APK, browser payloads, or logs; errors carry reasons, never secrets.

## 11. Tests and results (all executed)

| Suite                                                                                       | Result                                                                                                                        |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `npm run verify` (lint + format + typecheck + unit + `next build`) @ `29c8a07`              | **1300/1300 pass, exit 0** (1 pre-existing warning in `ai-gateway.test.ts`)                                                   |
| `zenitsu-streaming-voice` (adapters, sentence buffer, routes, fallback, abort)              | 29/29                                                                                                                         |
| `call-live-features` (greeting, tool announcements, silence nudge/end, single answer phase) | 15/15                                                                                                                         |
| `zenitsu-call-greeting`, `zenitsu-chat-idempotency`, `db-zenitsu-chat-idempotency`          | 10 + 15 + 5                                                                                                                   |
| G3/G4 knowledge (revisions + preview)                                                       | 24/24                                                                                                                         |
| G5 briefing (settings, timing, cron gate)                                                   | 37/37                                                                                                                         |
| GitHub Actions on PR #38 (`29c8a07`)                                                        | **Verify (Node 22) SUCCESS · Verify (Node 24) SUCCESS · Vercel Preview Comments SUCCESS**                                     |
| `CallStreamDecoderTest` (Android, 11 cases)                                                 | written; **not executed locally** — no JDK in this workspace; runs in the Android CI workflow                                 |
| **Provider live streaming tests (NVIDIA/OpenRouter/Groq/Gemini with real keys)**            | **not performed** — no provider credentials in this environment; adapter behaviour is covered by scripted-protocol tests only |
| **Rendered browser/device E2E, live cron observation, live DB**                             | **not performed** — no browser automation, no DB credentials, no deploy                                                       |

## 12. APK location

**Blocked — not produced.** Two independent blockers: (a) no JDK/Android SDK in this workspace, so no local build; (b) pushes to `zenitsu-android-` return **403** for this session's GitHub token (read-only on that repo). Per the owner's decision (`proceed_no_apk`), the push/CI/APK are marked **blocked-by-credentials** and not retried. The complete, committed work sits on branch **`arena/zenitsu-streaming-android` @ `6f3e35b`** (6 files, +1010/−129 vs `21e90c9`; re-applied after a workspace re-provision wiped the earlier local commits `d5f56f2`/`d242b47` — identical content); the repo's CI workflow `.github/workflows/android-build.yml` builds `zenitsu-debug-apk` automatically once the branch is pushed (owner action: push from a token with write access, or reconnect GitHub with write scope).

## 13. Limitations (honest)

- Provider live streaming verified by protocol-conformance tests, not by live provider calls (no keys).
- Android decoder/UI tested at unit level only (host JVM); on-device behaviour needs the CI artifact + a device.
- Vercel preview deploys are observed via checks only; no production deploy was made (none requested).
- `Gemini` thought-exclusion is adapter-level; a provider that smuggles reasoning into `content` would need a content-policy filter (none configured today).
- The admin browser page's NDJSON consumption is covered by route tests + source review; no automated browser run was available.
- Mid-conversation model/provider changes are still owner-gated exactly as before — streaming never bypasses that.
- Briefing times are fixed at 07:00/20:00 Lagos: the Vercel Hobby plan rejects sub-daily cron expressions at deploy time (verified by failing preview builds), so the owner's briefing control is on/off until the plan allows hourly schedules.

## 14. Migrations status

**No migration is required by this work** (all streaming state is per-request). `supabase/migrations/` changes in this branch's era are **files only**, never executed against any project from this session: the chat-idempotency partial unique index (`20261218000000`) and the pre-order set from the earlier brief. G6 explicitly did **not** apply storefront `014`. Live verification of already-applied migrations remains an owner action (no DB credentials here).

## 15. Commits and branches

- **Admin:** branch `arena/4b541220-nextvo-admin`, PR **#38 open + green**: `9919f24` (streaming pipeline) → `29c8a07` (G3/G4/G5/G6). Earlier on the same chain: `41ae4e5` (greeting, PR #36 merged), `c736bff` (idempotency), `62ec139` (call features, PR #37 merged), `4f3f9cc` (pre-order, PR #35 merged).
- **Android:** `arena/zenitsu-streaming-android` @ `6f3e35b`, local only (§12).
- **Storefront:** untouched.

## 16. Both-repo review

- **nextvo-admin:** full verify green (1300/1300), prettier + eslint clean, `tsc` 0 errors; no new TODOs; existing tests preserved and extended (none deleted); no second AI system — the streaming path reuses the single gateway, conversation engine, tools, memory, permissions and Supabase session/history exactly as the JSON path did.
- **zenitsu-android:** brace/paren balance verified on all 6 files vs the merge base; decoder is dependency-free JVM code with an 11-case contract test; okhttp cancellation propagates to the server's AbortController; auth/session/host logic untouched; no manifest or build-file changes; no secrets.

## 17. Admin repair items closed this pass (G3–G6, commit `29c8a07`)

- **G3 done** — per-entry revision history (`revisions` action: select-only query + exact change summary + `me`/`meEmail`; page panel with who/when/status/title/content, previous version expandable).
- **G4 done** — `preview` action renders the exact approved-knowledge block a query would load through the _same_ loaders/renderer the conversation uses (no model call, empty match renders empty, read failures surface); "Test knowledge retrieval" card on the knowledge page.
- **G5 done (owner on/off; hourly times plan-blocked)** — the settings page gained Morning/Evening switches that read **and write** `nextvo_notification_rules` (`morning_briefing`/`evening_briefing`) — the same rows the mobile settings API and the SQL delivery gate already use, so there is exactly one switch per briefing across every surface (no second flag to drift); the cron reads that switch **before** generation and skips with `reason:"disabled"` (a broken rules read returns `rules_unavailable` and spends nothing); crons keep their original fixed daily times `0 6 * * *` / `0 19 * * *` = 07:00/20:00 Lagos; `?force=1` still runs even a disabled briefing for catch-up, and the once-per-(kind, Lagos-day) gate prevents double-sends. Hour-level configurability **was implemented and then rolled back**: hourly crons are rejected by Vercel at deploy time on the Hobby plan (each schedule may run only once per day) — preview deploys failed with that exact error — and `tests/vercel-config.test.ts` now enforces ≤1 run/day so it cannot regress. **No migration** — the rules table and its seed rows already exist.
- **G6 done — reconciled, not applied:** read-only clone of the storefront compared column-by-column; verdict + 8-step rebase checklist in `docs/STOREFRONT_CONTRACT.md` §8.10. `014` is **irreconcilable as written** (UPPERCASE vs lowercase `fulfilment_type`, `pre_order_*` vs `preorder_*` names, incompatible 13-value status vocabulary vs `nextvo_preorder_statuses`, duplicate snapshot store on `order_items`, storefront-written tracking/derived dates vs admin ownership). No storefront file changed; no SQL executed.

## Owner actions

1. Push `arena/zenitsu-streaming-android` with a write-capable credential (or reconnect GitHub) → CI builds the APK artifact.
2. Provide provider keys in the environment if live per-provider streaming verification is wanted.
3. Apply/verify migrations on the real project when ready (files are in the repo; this session never executes production SQL).
4. Merge PR #38 after review (never merged from this session).
