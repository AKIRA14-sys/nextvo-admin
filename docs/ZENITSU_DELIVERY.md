# ZENITSU — delivery report

Nine stages. This report covers what was built, what was proven, what was not, and what
you have to decide.

**Branches:** `arena/bc2fb711-nextvo-admin`, built on `main` at `f2ac822`.
**Range:** 58 files, +10,421 / −233 across the nine stages.
**Test result:** `npm run verify` → **626/626 passing**, clean build, clean prettier, clean tsc.
**Production database:** unchanged. Not one statement from this work has been applied to
Supabase. See `docs/ZENITSU_MIGRATIONS.md`.

---

## The one-paragraph summary

Zenitsu now keeps permanent conversation history and memory, answers questions about the
business from verified data, proposes actions that a human must approve before anything
happens, sends scheduled briefings and alert notifications through a gate that fails
closed, speaks with one consistent personality on every surface, and can hold a voice
conversation in the browser with a full transcript, a history page, and an export. The
parts that are not real are documented as not real — there is no server-side speech-to-text
and no Android app, and neither is claimed.

---

## Stage checklist

| Stage                        | Delivered                                                                   | Commit        | Tests added                         |
| ---------------------------- | --------------------------------------------------------------------------- | ------------- | ----------------------------------- |
| 1 — History and memory       | Permanent conversations, messages, memories; export; owner-confirmed delete | `71fb8a6`     | SQL suite created (`3ed9952`)       |
| 2 — Business intelligence    | Revenue/date accuracy, BI tools, Lagos-day definition                       | `71a67e4`     | accuracy suite                      |
| 3 — Approval → execution     | Action requests, human decision, claim-then-complete, append-only audit     | `e94c180`     | approval/audit suite                |
| 4 — Automation and briefings | Notification rules, five-gate delivery, briefings, event monitoring         | `6f45bd4`     | 20 SQL + 17 TS                      |
| 5 — Personality              | One centralised prompt, composed into every surface                         | `3ff98ae`     | 11 (source scan across all prompts) |
| 6 — Calling                  | Session RPCs, turn engine, call screen, transcript provenance               | `0e3615f`     | 20 SQL + 17 TS                      |
| 7 — Microphone               | Six distinct permission states, pre-call read, retry only when it can work  | `4f1efb9`     | 23                                  |
| 8 — History and isolation    | Search/paging/export, abandoned-call sweep, column-scoped grant             | `81e2bc9`     | 20 SQL + 13 TS                      |
| 9 — Integration              | Cross-stage seam checks, docs, this report                                  | (this commit) | 20                                  |

---

## What was inspected before building

Each stage began by reading what was already there rather than assuming. That is where
three of the four real defects came from:

- **Stage 4:** `nextvo_notification_log` already existed in `supabase/admin-setup.sql`.
  A `create table` would have failed on any real database. It is altered instead.
- **Stage 6:** the turn-ownership check used `nextvo_is_admin()`, which is unreachable for
  a service-role connection — so Zenitsu could never store its own reply. Found by a test,
  not by reading.
- **Stage 8:** the `nextvo_call_sessions` grant was table-wide, so any signed-in admin could
  rewrite `started_at`, `admin_id` or `status` on their own calls. That is a falsifiable
  record, which is no record at all. Since fixed to a column-scoped grant on `note`.
- **Stage 9:** confirmed every one of the twelve Zenitsu API routes refuses an anonymous
  caller, and that no route builds the service-role client before identifying the caller.

---

## Database changes — every object, listed

Six migration files, in this apply order. All are additive; none drops, truncates or
rewrites. Full detail with per-object verification queries is in
`docs/ZENITSU_MIGRATIONS.md`.

| #   | File                                                | Objects                                                                                                                                                                                                                 |
| --- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `20261207090000_nextvo_zenitsu_history_memory.sql`  | `nextvo_zenitsu_conversations` (+`message_count` cache), `nextvo_zenitsu_messages`, `nextvo_zenitsu_memories`; RPCs `…_rename_conversation`, `…_delete_conversation`, `…_export_conversation`, `…_remember`, `…_forget` |
| 2   | `20261207120000_nextvo_bi_revenue_accuracy.sql`     | `nextvo_admin_verified_revenue`, `nextvo_admin_settlement_split`; one `nextvo_is_admin()` replace                                                                                                                       |
| 3   | `20261207180000_nextvo_zenitsu_execution_audit.sql` | `nextvo_action_requests`, `nextvo_action_audit` (append-only), `nextvo_action_kinds`, six lifecycle RPCs, `nextvo_expire_actions`, `nextvo_action_summary`                                                              |
| 4   | `20261207210000_nextvo_zenitsu_notifications.sql`   | `nextvo_notification_rules`; alters existing `nextvo_notification_log` (+3 nullable columns); `nextvo_should_notify`, `nextvo_record_notification`, `nextvo_notification_quiet_now`                                     |
| 5   | `20261207230000_nextvo_zenitsu_calls.sql`           | `nextvo_call_sessions`, `nextvo_call_turns`; `nextvo_call_start`, `…_end`, `…_add_turn`, `…_transcript`; partial unique index for one live call per admin                                                               |
| 6   | `20261207233000_nextvo_call_history_security.sql`   | `nextvo_call_history`, `nextvo_call_sweep_abandoned`, `nextvo_call_export`; one index                                                                                                                                   |

**Destructive operations:** none. Stage 9 has a test that fails the build if a `drop table`,
`drop column`, `truncate`, or an unscoped `delete` ever appears in a Zenitsu migration. The
one `delete from` in the set (conversation deletion) is owner-scoped, admin-gated, and
requires the conversation title to be typed back as confirmation.

**Applying is your decision.** An amendment, not a rewrite: if you applied file 5 before
this work was finished, re-run its grant statement — it is written out in
`docs/ZENITSU_MIGRATIONS.md` under Stage 8.

---

## API surface

| Route                                    | Methods            | Notes                               |
| ---------------------------------------- | ------------------ | ----------------------------------- |
| `/api/zenitsu/chat`                      | POST               | The assistant. Cookie auth.         |
| `/api/zenitsu/conversations`             | GET, POST          | List, create                        |
| `/api/zenitsu/conversations/[id]`        | GET, PATCH, DELETE | Delete needs the typed title        |
| `/api/zenitsu/conversations/[id]/export` | GET                | One conversation as JSON            |
| `/api/zenitsu/memories`                  | GET, POST, DELETE  | Durable facts                       |
| `/api/zenitsu/approvals/[id]`            | GET, POST          | Read a request; record an execution |
| `/api/zenitsu/speak`                     | POST               | Fish TTS; free models only          |
| `/api/zenitsu/call`                      | POST, PATCH, GET   | Start, end, transcript/list         |
| `/api/zenitsu/call/turn`                 | POST               | One turn; 15-minute cap             |
| `/api/zenitsu/call/history`              | GET                | Paged and searchable                |
| `/api/zenitsu/call/history/export`       | GET                | Attachment                          |
| `/api/zenitsu/export`                    | GET                | Everything, for backup              |

All twelve require an admin session. Eleven use the shared `requireAdmin()` guard; `chat`
and `speak` check inline (they predate the extraction) and a Stage 9 test verifies every
route in the tree, not just the new ones.

---

## Environment variables

No values here, and no secrets in any client bundle — a Stage 9 test reads every
`"use client"` file and fails if one references a key.

| Variable                                                             | Needed for                  | If absent                               |
| -------------------------------------------------------------------- | --------------------------- | --------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`                                           | everything                  | app does not start                      |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY`                                      | session                     | app does not start                      |
| `SUPABASE_SERVICE_ROLE_KEY`                                          | server-origin turns, export | server turns fall back to `typed`       |
| `FISH_API_KEY`                                                       | voice                       | text-only; the call still works         |
| `FISH_VOICE_ID_ZENITSU`                                              | Zenitsu's voice             | `voice.generated = false` with a reason |
| `FISH_TTS_MODEL`                                                     | voice model                 | `s2.1-pro-free`                         |
| `NVIDIA_API_KEY`                                                     | primary LLM                 | next provider                           |
| `GEMINI_API_KEY`                                                     | fallback LLM                | next provider                           |
| `OPENROUTER_API_KEY`                                                 | last fallback               | replies fail honestly                   |
| `GROQ_API_KEY`                                                       | **disabled**                | ignored by design                       |
| `NEXTVO_AI_ALLOW_PAID`                                               | paid models                 | must be exactly `"true"` to opt in      |
| `CRON_SECRET`                                                        | briefings, low stock        | cron routes refuse to run               |
| `BRIEFING_ALERT_PHONE`, `LOW_STOCK_ALERT_PHONE`                      | WhatsApp                    | alerts skipped                          |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION` | WhatsApp                    | alerts skipped                          |
| `PAYSTACK_SECRET_KEY`, `FLUTTERWAVE_SECRET_HASH`                     | payment webhooks            | webhook verification fails closed       |

`CRON_SECRET` and the WhatsApp values are **not present in the current Vercel
environment**, so briefings and alerts will not fire until they are set. That is a
configuration gap, not a code gap, and it is stated here rather than discovered later.

---

## Test results

```
npm run verify
  tests 626 · pass 626 · fail 0
  build: clean
  prettier: clean
  tsc: clean
  eslint: 0 errors (1 pre-existing warning in tests/ai-gateway.test.ts)
```

58 test files. The SQL suites execute real migrations against PGlite (Postgres compiled to
WASM) and exercise real RLS policies; 122 of the 626 assertions are SQL-level.

**What the tests actually cover, by claim:**

- _Isolation_ — a second admin's call id returns zero rows, exactly as a nonexistent id
  does; a customer sees nothing; the tables themselves are row-filtered, not just the RPCs.
- _Immutability_ — turns and audit rows reject update and delete; the note is the only
  client-writable column on a session.
- _The human gate_ — no server-side engine can call `decide_approval`; only a signed-in
  person in the browser can.
- _Personality_ — a source scan across every prompt-producing file proves the identity
  exists once, in `agent.ts`, and nowhere else.
- _Honesty_ — a test fails if any file imports a transcription SDK, because the docs say
  there is none.
- _Secrets_ — a test reads every client component and fails if a key is referenced.

---

## Known limitations, stated plainly

1. **No server-side speech-to-text, no STT provider configured.** Transcription is the
   browser's `SpeechRecognition`, which Chrome and Edge have and Firefox generally does
   not. A call is a text conversation with a voice interface on top. Saying otherwise would
   be the single most misleading thing this report could do.
2. **No media server, no WebRTC, no audio relay, no recording.** Audio never leaves the
   browser. The transcript is the only record, and each line is labelled with its origin.
3. **No Android app.** `docs/ZENITSU_ANDROID_BACKEND.md` is a contract for a separate
   repository. It is not built there, and nothing here claims it is.
4. **PGlite is not Supabase.** The harness proves the SQL is valid Postgres and that the
   policies behave; it cannot prove Storage, Realtime, GoTrue or PostgREST parity.
5. **Refunds cannot carry `verified_at`** under the current constraint. Documented in
   `docs/ZENITSU_MIGRATIONS.md`; widening it is a schema decision, not a bug fix, so it was
   not slipped in.
6. **`src/lib/supabase/config.ts` caches env at import.** Changing a Supabase env var needs
   a redeploy, not just a restart.
7. **Cron secrets and WhatsApp credentials are not set in Vercel.** Briefings and alerts
   are inert until they are.
8. **Browser speech recognition is inaccurate in exactly the conditions a shop has** — a
   fan, a customer talking, traffic. Turns are recorded as heard, with no confidence score.

---

## Existing functionality

Preserved. Every stage ran the previous stages' tests before advancing, and all 626 pass
together. No security policy was loosened to make anything pass; the only grant change in
the entire set made access _narrower_ (the Stage 8 column-scoping), and the full suite was
re-run against it. No code was removed to make a build succeed.

---

## What you need to do

1. **Read the six migration files** and apply them in order, or decide not to.
   `docs/ZENITSU_MIGRATIONS.md` has per-object verification queries after each one.
2. **Set `CRON_SECRET`** (plus the alert phones and WhatsApp values, if you want alerts) in
   Vercel, or briefings will stay silent.
3. **Set `FISH_API_KEY` and `FISH_VOICE_ID_ZENITSU`** if you want Zenitsu to speak.
   Without them the call is a text call, and the screen says so.
4. **Try a call in Chrome**, on https, and check the transcript labels match what you
   actually said.
