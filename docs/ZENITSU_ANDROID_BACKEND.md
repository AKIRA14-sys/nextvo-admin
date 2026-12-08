# Zenitsu Android app — backend specification

**For:** the coding agent building the APK in its own repository.
**Status of this document:** the endpoints it describes are **specified, not built.**
Nothing in this repository serves them yet. Do not build against them expecting a 200.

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
