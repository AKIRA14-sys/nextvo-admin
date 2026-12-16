# Zenitsu Android app — backend specification

**For:** the coding agent building the APK in its own repository.
**Status of this document:** sections 1–8 below are the original _specification_ (cookie-era).
**Section 9 onwards is what is now built in this repository for the mobile client** —
bearer-authenticated, admin-only routes under `/api/mobile/**`, backed by
`supabase/migrations/20261215100000_nextvo_zenitsu_mobile.sql`. The APK itself lives in a
**separate repository** (`AKIRA14-sys/zenitsu-android-`); it is not part of this repository
or its build.

Read [AI_GATEWAY_CONTRACT.md](./AI_GATEWAY_CONTRACT.md) first. This document assumes
everything in it and adds only what is specific to a mobile client.

---

## 1. Why the APK is a separate repository

The admin is a Next.js app that authenticates with Supabase cookies. An APK cannot hold a
cookie jar the way a browser does, cannot be deployed by pushing to this branch, and
cannot be tested by the same suite. Putting Android sources here would mean one repository
with two build systems, two release paths and no way to test either end to end.

So: **backend endpoints and this written contract live here. The APK lives elsewhere.**

---

## 2. What the app is for

A single-job app: the owner asks Zenitsu about the store from a phone, and approves or
rejects what needs authority. It is not a second admin panel. There is no product editing,
no order dispatch, no settings, no analytics screen.

Everything the app can do, it can do through three calls plus auth.

---

## 3. Authentication

The web admin uses a Supabase cookie session. That does not work from an APK, so the
mobile client uses a **bearer token** in the `Authorization` header.

```
POST /api/mobile/auth/exchange      (specified, not built)
Content-Type: application/json

{ "email": "...", "password": "..." }
→ 200 { "access_token": "...", "refresh_token": "...", "expires_in": 3600 }
→ 401 { "error": "..." }        wrong credentials
→ 403 { "error": "..." }        valid Supabase account, not an admin
```

Rules that the implementation must follow:

- The token is a Supabase access token, obtained server-side. **The app never holds the
  service-role key**, and the service-role key never leaves the server.
- The exchange route checks `isAuthorizedAdmin` before issuing anything. A valid customer
  account must get a 403, not a working token.
- Every protected route accepts **either** the existing cookie session **or** a bearer
  token, and both go through the same `isAuthorizedAdmin` check. There must not be a
  second, weaker path for mobile.
- Refresh uses the standard Supabase refresh flow. The app stores both tokens in
  Android's `EncryptedSharedPreferences`, not in plain preferences.
- On 401 the app re-exchanges once, then sends the user to the login screen. It must never
  retry in a loop: a cached bad token would otherwise hammer the endpoint.

**Specified, not built.** Today the only working credential is the browser cookie.

---

## 4. Endpoints

### 4.1 Ask Zenitsu

```
POST /api/zenitsu/chat
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "message": "How did today go?",
  "conversation_id": "uuid or null",
  "history": [{ "role": "user", "content": "..." }, { "role": "assistant", "content": "..." }]
}
```

This endpoint **already exists** and already works with a cookie. Adding bearer support is
the only change needed for mobile.

Response (200) is [contract §4.3](./AI_GATEWAY_CONTRACT.md) plus:

```json
{
  "reply": "...",
  "conversation_id": "uuid",
  "provider": "nvidia",
  "model": "...",
  "stored": true,
  "tool_results": [{ "tool": "revenue_summary", "data_available": true, "read_at": "..." }]
}
```

- `history` is capped server-side; the app should send at most the last 8 turns.
- Send `conversation_id` back on every subsequent message to continue the thread.
- `stored: false` means the reply is real but the transcript could not be saved. Show the
  reply; do not retry, or the owner gets the same answer twice.

**Error handling the app must implement:**

| Status | `failure`          | What the app shows                                                        |
| ------ | ------------------ | ------------------------------------------------------------------------- |
| 403    | —                  | "This account is not an administrator." Sign out.                         |
| 429    | `budget_exhausted` | "Daily limit reached. Try again tomorrow." No retry button.               |
| 502    | `all_unavailable`  | "Zenitsu could not reach a provider. Nothing was changed." Retry allowed. |
| 503    | —                  | "Zenitsu is not configured on the server." Not retryable by the user.     |

The app must **never** display a failed turn as an answer. A 502 is not "the store had no
revenue".

### 4.2 Speech

```
POST /api/zenitsu/speak
Authorization: Bearer <access_token>
Content-Type: application/json

{ "text": "Good evening, sir. ..." }
→ 200 audio/mpeg  (raw bytes)
→ 502/503 { "error": "...", "failure": "not_configured" | "rejected" | ... }
```

**Already exists** with cookie auth. Text is capped at 1500 characters.

- A failure here must never hide the written reply. Play is optional.
- The app should cache nothing: the audio corresponds to one reply at one moment.

### 4.3 Approvals

```
GET /api/mobile/approvals?status=pending      (specified, not built)
Authorization: Bearer <access_token>
→ 200 { "approvals": [ { "id": "...", "action": "issue_refund", "summary": "...",
        "reason": "...", "estimated_cost_ngn": 12000, "status": "pending",
        "requested_at": "..." } ] }

POST /api/mobile/approvals/{id}/decide         (specified, not built)
{ "approve": true, "note": "..." }
→ 200 { "id": "...", "status": "approved", "decided_at": "...", "decided_by": "..." }
→ 409 { "error": "..." }        already decided
```

Why a mobile route rather than calling the RPC directly: the app must not need to know
about `nextvo_zenitsu_decide_approval`, and a single route can both re-check admin rights
and return a clean 409 when a request was already handled on the web.

Requirements:

- The server re-reads the request before deciding. The app's payload is not trusted to be
  current: two devices showing the same pending card must not both "win".
- `409` means someone already decided it. The app refreshes the list and says so.
- Approve must be a **deliberate action**: a long press or a confirmation dialog naming
  the action and any amount. Not a single tap on a scrolling list.

---

## 5. Notifications

The morning and evening briefings are delivered by the existing cron to WhatsApp. **Do
not build a second notification system.** If push notifications to the app are wanted
later, they should be added as another delivery channel for the same briefing output,
reusing the same cron and the same text, rather than a parallel scheduler.

FCM registration and server-side send would be new infrastructure. It is not specified
here because it does not exist and inventing a spec for unbuilt infrastructure is how
documents start lying.

---

## 6. What the app must not do

- **No service-role key in the APK.** Anything shipped in an APK is readable.
- **No direct database access.** Supabase was configured with publishable keys for the
  storefront; an APK holding one would be a direct API surface with no server in between.
- **No offline cache of figures.** A cached ₦120,000 from yesterday displayed today is a
  false report. Cache the conversation text if useful, and mark it as history.
- **No background polling.** Each poll is a session round-trip; a 15-minute timer would
  make 96 a day for no benefit.
- **No promise of full-screen calls.** Android can open an activity from a notification,
  but whether it appears full-screen is the OS's decision. Any design that claims
  otherwise will be wrong on some devices.

---

## 7. Sequence for a first message

```
1. app        → POST /api/mobile/auth/exchange          (401/403 handled)
2. server     → Supabase signInWithPassword + isAuthorizedAdmin
3. app        stores tokens in EncryptedSharedPreferences
4. app        → POST /api/zenitsu/chat  { message, conversation_id: null }
5. server     → gateway: budget → NVIDIA → (Gemini) → (OpenRouter)
6. server     → tool calls against the admin's own session
7. server     → prose answer, persisted with the conversation
8. app        shows reply + which records were read
```

Step 5 is where a provider can be slow. The app should show a progress indicator and
allow the request to run for up to 60 seconds before timing out — the same ceiling the
route declares.

---

## 8. Versioning

This document is versioned with the gateway contract. When an endpoint here moves from
"specified" to "built", that is a version bump, and the app's minimum supported version
should be stated next to it.

---

## 9. Built mobile backend (bearer auth) — current state

Everything in this section **is implemented and covered by tests** in this repository. The
Android client lives in a separate repository and talks only to these endpoints; it never
holds a Supabase service-role key and never talks to Postgres directly.

### 9.1 Authentication

The mobile client uses a **Supabase access token** in `Authorization: Bearer <token>`, not
a cookie. Every route below verifies that token with Supabase's auth server
(`auth.getUser(token)`) and applies the **same** `isAuthorizedAdmin` rule as the web guard.
A valid non-admin account gets `403`; a missing/expired token gets `401`; a deployment with
no Supabase config gets `503`. There is no weaker mobile path.

| Route                      | Method | Purpose                                                                                                                                              |
| -------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/mobile/auth/login`   | POST   | `{ email, password }` → `{ access_token, refresh_token, expires_in }`. Non-admin accounts are refused `403` and their session is revoked.            |
| `/api/mobile/auth/refresh` | POST   | `{ refresh_token }` → new tokens; admin rights re-checked on every refresh; a refused token is `401` (the app returns to sign-in once, never loops). |
| `/api/mobile/auth/logout`  | POST   | Revokes this device's session (`scope: "local"`).                                                                                                    |
| `/api/mobile/auth/login`   | GET    | Validates the current bearer token: `{ ok, admin: { id, email } }`.                                                                                  |

The per-request Supabase client carries the caller's own JWT, so every query runs under
RLS and every definer function checks `nextvo_is_admin()` against the real `auth.uid()`.

### 9.2 Calls

| Route                            | Method | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/mobile/calls`              | POST   | Start an outgoing call (`nextvo_call_start_mobile`; recorded `transport = 'mobile'`, `direction = 'outgoing'`). `409` if one is already live. Returns `{ session, maxSeconds }` (cap 15 min).                                                                                                                                                                                                                                                 |
| `/api/mobile/calls`              | PATCH  | `{ sessionId, reason }` → end the call (idempotent; first reason kept).                                                                                                                                                                                                                                                                                                                                                                       |
| `/api/mobile/calls/ring`         | GET    | The incoming call ringing at this owner (`?adopt=<id>` returns one without changing it). Sweeps expired rings first.                                                                                                                                                                                                                                                                                                                          |
| `/api/mobile/calls/ring`         | POST   | `{ callId, action: "answer" \| "decline" \| "missed" }`. Answer only moves a live `ringing` call; every failure is `409` so a guessed id cannot confirm another admin's call.                                                                                                                                                                                                                                                                 |
| `/api/mobile/calls/turn`         | POST   | `{ sessionId, text, source: "device" \| "typed", atSeconds? }` → `{ reply, provider, dataAvailable, unavailable, voice: { generated, audioBase64?, contentType?, reason? }, origin, ended? }`. Runs the **same** `runZenitsuTurn` with `CALL_TOOLS` as the web call. The owner's text is stored with origin `device` or `typed` (never `server`); Zenitsu's answer is stored with origin `server` only when the service-role client wrote it. |
| `/api/mobile/calls/history`      | GET    | Paged history (`?q=&limit=&offset=`) from `nextvo_call_history_mobile`: `direction`, `transport`, `status` (incl. `missed`/`declined`/`failed`), timestamps, `summary`, `followUps`. Scoped to `auth.uid()` in SQL.                                                                                                                                                                                                                           |
| `/api/mobile/calls/{id}`         | GET    | One call: session, full transcript (`turns` with `origin`), `summary`. `404` for a foreign or unknown id (`nextvo_call_detail` returns null). `?summarize=1` generates and stores a summary for a finished call (same gateway, budget, prompt layers).                                                                                                                                                                                        |
| `/api/mobile/calls/{id}/summary` | POST   | Generate and store a summary once for a finished call. Existing summary returned without a provider call; live/empty call → `409`; no eligible provider → `502`/`429`.                                                                                                                                                                                                                                                                        |
| `/api/mobile/calls/dispatch`     | POST   | Lets the open app ask the server to drain the event-call outbox now (same recovery-first order and server-only dispatch decision as `POST /api/zenitsu/call/dispatch`, with bearer auth). Takes no input; returns counts and the call ids it created.                                                                                                                                                                                         |

**Speech-to-text is on the device.** The Android app uses its own recogniser; only text
reaches these routes, labelled `device`, exactly as the web call labels browser-recognised
text `browser`. There is still **no server-side speech-to-text**, and no audio is stored
or relayed through Supabase Realtime. Text-to-speech is the existing Fish Audio adapter
(free model ids only); a TTS failure degrades to text without losing the reply.

### 9.2a Chat, history, speech and approvals

| Route                               | Method | Purpose                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/mobile/chat`                  | POST   | `{ message, conversation_id? }` → the bearer twin of `POST /api/zenitsu/chat`: same `converse` engine, same CHAT_TOOLS, same history/memory from Postgres, same budget. `429` on `budget_exhausted`, `503` when no provider is configured, `502` when every provider failed. Never trusts a client transcript. |
| `/api/mobile/conversations`         | GET    | This admin's conversations, paged (`?q=&limit=&offset=`). Ownership enforced in `nextvo_zenitsu_list_conversations`.                                                                                                                                                                                           |
| `/api/mobile/conversations/{id}`    | GET    | One conversation's messages, oldest first, plus `hasMore`. `404` for a foreign or unknown id.                                                                                                                                                                                                                  |
| `/api/mobile/speak`                 | POST   | `{ text, surface?: "chat" \| "call" }` → `{ audioBase64, contentType, model }`. Optional (the app can use Android's own TTS); a failure is a stated reason, and the written reply is never lost.                                                                                                               |
| `/api/mobile/approvals`             | GET    | The approval queue (`?status=pending\|approved\|rejected\|expired`, default pending) plus the action registry. Shared across admins, read through the caller's own token.                                                                                                                                      |
| `/api/mobile/approvals/{id}/decide` | POST   | `{ approve, note? }`. Re-reads the row, then calls `nextvo_zenitsu_decide_approval` on the owner's own session. `409` when the request is no longer pending (someone already decided it). Nothing in the assistant can reach this route.                                                                       |

### 9.3 Devices and push

| Route                           | Method | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/mobile/devices`           | GET    | This admin's registered push devices (no token is ever echoed).                                                                                                                                                                                                                                                                                                                                                             |
| `/api/mobile/devices`           | POST   | `{ token, device_name?, app_version?, platform?: "android" }` → registers/refreshes this installation's FCM token (`nextvo_push_device_register`).                                                                                                                                                                                                                                                                          |
| `/api/mobile/devices`           | DELETE | `{ token }` → revokes it (`nextvo_push_device_revoke`).                                                                                                                                                                                                                                                                                                                                                                     |
| `/api/mobile/devices/test-push` | POST   | Sends the harmless `{ type: "test", title: "Zenitsu Connection Test", message: "Firebase push notifications are working!" }` data message to **this admin's own** active devices. The request body is ignored (never a token source): 200 with `sent`/`invalidTokens`/`failed` counts, 409 with no active device, 502 when FCM rejects everything, 503 when FCM is unconfigured. No call session, no dispatcher, no outbox. |

Only devices with `admin_id = auth.uid()` can be registered or revoked, and the server pushes
a ring **only** to `admin_id = session.admin_id`. A token is never logged or returned. The
test push follows the same scoping: its tokens are read through the caller's RLS-filtered
session, so one admin can never aim it at another admin's device.

**Push delivery:** `src/lib/server/mobile/fcm.ts` sends FCM HTTP v1 **data-only** messages
(`android.priority = HIGH`, TTL bounded to the ring expiry) — no dependency beyond
`node:crypto`. The existing dispatch (`POST /api/zenitsu/call/dispatch`,
`/api/cron/event-calls`) and briefing cron now call `pushRingingCalls()` after creating a
ringing session, and the briefing cron calls `nextvo_dispatch_briefing_call` **only after**
`nextvo_notification_gate` allowed the briefing. Each attempt is recorded on the call in
`nextvo_call_events` (`push_sent` / `push_skipped` / `push_failed`) and a ring is not pushed
twice. If FCM is unconfigured or a push fails, the session is still `ringing` and the app
finds it by polling `/api/mobile/calls/ring` while open. **Push is not a guarantee** on every
Android/OEM/battery condition — see the app README.

### 9.4 Home, settings, diagnostics

| Route                     | Method | Purpose                                                                                                                                                                                                                                                                                 |
| ------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/mobile/home`        | GET    | One round trip for the Home screen: account, `serverTime`, `lastConversation`, `nextBriefing` (derived from the real 07:00/20:00 Lagos schedule and the briefing rules; `enabled: false` when switched off), recent `notifications` from `nextvo_notification_log`.                     |
| `/api/mobile/settings`    | GET    | Current `incomingCallsEnabled`, `briefingsEnabled`, `morningEnabled`, `eveningEnabled`, `quietHours`, `ringSeconds`, `schedule`.                                                                                                                                                        |
| `/api/mobile/settings`    | PATCH  | Edit those settings on the existing tables (`nextvo_zenitsu_call_preferences`, `nextvo_notification_rules` `morning_briefing`/`evening_briefing`/`product_published`, and `addressAs` in the `zenitsu` `nextvo_store_settings` row). No new settings table. Reads back what was stored. |
| `/api/mobile/diagnostics` | GET    | Settings "test connection": database reachable + migration applied, AI providers configured, TTS configured, FCM configured. `?deep=1` also runs one tiny per-provider reachability check. No key is ever returned.                                                                     |

### 9.5 Error shape

All mobile routes return JSON; failures are `{ "error": "<sentence>" }` with
`400/401/403/404/409/413/415/429/500/502/503/504`, never a stack trace. Request bodies are
read through the shared bounded reader (`parseMobileBody` / `readBoundedJson`).

### 9.6 Not built here (honest gaps)

- **No WebRTC media path.** Calls are turn-based: on-device STT → `POST .../turn` → text
  reply + Fish TTS audio. Real-time full-duplex WebRTC is neither implemented in this
  backend nor promised.
- **No server-side STT provider** is configured or claimed.
- **No desktop/iOS client.**
- Firebase credentials (`FIREBASE_*`) and the app's `google-services.json` are deployment
  configuration, not committed here.
