# Zenitsu Android ↔ NEXTVO Admin integration — Phase 1 audit

Inspect-only report produced before any implementation change. Sources: the
`zenitsu-android-` repository (contract doc `backend/docs/ZENITSU_ANDROID_BACKEND.md`,
client code under `app/src/main/java/com/nextvo/zenitsu/`, handoff snapshot
`backend/nextvo-admin-files/`, patch `backend/nextvo-admin-mobile-backend.patch`), this
repository at `main` (post-PR #30), and the connected Vercel account.

## What the client actually calls (27 operations)

| Area        | Operations                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth        | `POST/GET /api/mobile/auth/login`, `POST .../refresh`, `POST .../logout`                                                                                                                                                                                                                                                                                                              |
| Identity    | `GET /api/mobile/home`                                                                                                                                                                                                                                                                                                                                                                |
| Chat        | `POST /api/mobile/chat`; `GET /api/mobile/conversations[?limit]`; `GET /api/mobile/conversations/{id}[?limit]`; `POST /api/mobile/speak`                                                                                                                                                                                                                                              |
| Calls       | `POST /api/mobile/calls` (start → `{session,maxSeconds}`); `PATCH /api/mobile/calls` (end); `GET /api/mobile/calls/ring[?adopt]`; `POST /api/mobile/calls/ring` (answer/decline/missed); `POST /api/mobile/calls/turn`; `POST /api/mobile/calls/dispatch`; `GET /api/mobile/calls/history[?limit&q]`; `GET /api/mobile/calls/{id}[?summarize]`; `POST /api/mobile/calls/{id}/summary` |
| Settings    | `GET/PATCH /api/mobile/settings`                                                                                                                                                                                                                                                                                                                                                      |
| Devices     | `GET/POST/DELETE /api/mobile/devices`                                                                                                                                                                                                                                                                                                                                                 |
| Diagnostics | `GET /api/mobile/diagnostics[?deep]`                                                                                                                                                                                                                                                                                                                                                  |
| Approvals   | `GET /api/mobile/approvals[?status]`; `POST /api/mobile/approvals/{id}/decide`                                                                                                                                                                                                                                                                                                        |

Response keys, status codes and error shape (`{error,failure}`) were read from
`MobileApi.java`/`Repo.java` and match the handoff routes 1:1. The app refreshes a bearer
token once on 401 and never retries 403; login flow is `POST login` then `GET login`
(`whoAmI`).

## Patch verification

`git apply --check backend/nextvo-admin-mobile-backend.patch` succeeds against current
`main` — all 38 files (17 mobile routes, 6 `lib/server/mobile` modules, 2 cron routes,
dispatch, middleware, agent, `.env.example`, 2 docs, migration + down, 2 test files).
The handoff snapshot's shared files differ from current code **only** by the intended
additions (middleware +4, agent +18, dispatch +6, briefing +22, event-calls +4,
`.env.example` +13) — the snapshot was taken from this exact base, no drift.

## Auth & security design (verified in source)

- One guard, `requireMobileAdmin`: 503 if Supabase unconfigured → 401 missing/malformed
  bearer → 401 `auth.getUser(token)` rejects (server-side verification, not a local JWT
  decode) → 403 `isAuthorizedAdmin` (the same rule as the web guard in
  `src/lib/supabase/config.ts`).
- Every request uses a Supabase client bound to the caller's own JWT, so RLS and
  `nextvo_is_admin()` apply; no service-role key is ever constructed from a request.
- Login refuses non-admins with 403 (session revoked); refresh re-checks admin status on
  every call; bodies are bounded (`readBoundedJson`) and zod-validated; cross-admin
  records are unreachable (SQL functions filter `auth.uid()`, foreign ids answer 404).
- No secret ships in the APK: base URL is a `BuildConfigField` (default
  `https://nextvo-admin.vercel.app`, overridable via `-PzenitsuApiBaseUrl` /
  `ZENITSU_API_BASE_URL`); tokens live in `EncryptedSharedPreferences`.
- Service-role use is kept out of the mobile routes entirely (the test
  "no mobile route uses the cookie guard or builds a service-role client before checking
  the caller" enforces it). Login/refresh revoke a refused session through GoTrue's
  user-scoped `auth.admin.signOut(token, "local")` on the caller's own session — a
  best-effort step; the effective protection is that every route re-checks
  `isAuthorizedAdmin` and refresh re-checks on every exchange, so a refused token cannot
  be used or extended anywhere.

## Migration reconciliation (not applied)

`20261215100000_nextvo_zenitsu_mobile.sql` (plus its `down/` file):

- **Adds** three tables (`nextvo_call_events`, `nextvo_call_summaries`,
  `nextvo_push_devices`) — none exist in the current schema; no duplicates.
- **Widens** two check constraints (`transport`: `browser` → `browser|mobile`;
  `origin`: adds `device`) — both supersets, no row invalidated, no destructive SQL.
- Depends only on migrations already present (`notifications`, `calls`,
  `call_history_security`, `product_event_calls`); filename sorts after the latest
  existing migration. `direction`, `ring_reason`, `opening_message`, `ring_expires_at`
  already exist from `20261208090000` — not re-added.
- Reconciled and stored in `supabase/migrations/` for later application. **Not executed
  against any database in this stage.**

## Production domain (verified via Vercel)

Project `nextvo-admin` (`prj_bWBYrp3mK4T0VWjP97PMlXd9p92D`) is linked to
`AKIRA14-sys/nextvo-admin`, production branch `main`, production aliases include
**`nextvo-admin.vercel.app`** (READY, currently serving the PR #30 merge `8d2df9d`).
The Android default base URL is therefore the real production domain.

## Deployment requirements identified

- FCM push needs server env vars (service-account JSON; names documented in
  `.env.example`). Without them push is a recorded no-op and the app falls back to ring
  polling — the flow still works.
- The migration must be applied to Supabase project `eagalzikryikfibqcpsr` (manual,
  approved step — not done here).
- Existing Vercel crons (`briefing` ×2, `event-calls`, `low-stock`) keep their
  schedules; the two touched cron routes only gain a push step after their existing work.

## What this integration does not touch

No change to the ZENITSU chat model/provider/configuration, the agent engine or prompt
architecture (only an additive summary prompt export), the storefront/admin functionality,
approval semantics (approvals remain explicit; silence is never approval), or paid
telephony (no Twilio; calls are backend session + FCM + turn-based STT/TTS text).
