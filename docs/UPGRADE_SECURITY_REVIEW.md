# NEXTVO Admin — Security Review (upgrade scope)

Date: 2026-12-11 · Scope: this admin repo after the upgrade work (skills, QR, riders,
model panel). Method: code inspection + the test suite (`npm run verify`, 976 tests).
No production SQL was executed; no credentials were created, read or modified.

## 1. Authentication & authorization

- **Page access**: `src/middleware.ts` `PROTECTED_PATHS` covers every `(admin)` route
  including the new `/riders`; public paths are the login/reset/unauthorized/share
  pages only. Unmatched non-public paths still wait for a session check (mobile PWA
  behaviour preserved).
- **API routes**: admin routes call `getSupabaseServerClient()` then
  `auth.getUser()` + `isAuthorizedAdmin(user)` before doing anything (verified in
  `/api/ai/models`, `/api/products/ai-draft` and siblings). Mobile routes use
  `requireMobileAdmin` bearer auth **before** reading the body (FCM push route,
  PR #32).
- **No privilege escalation path found** in this repo: there is no code that creates
  admin users or elevates claims.

## 2. Row-level security

- New tables `nextvo_riders` / `nextvo_delivery_events`: RLS enabled, policies are
  `nextvo_is_admin() AND admin_id = auth.uid()` for all operations, `anon` revoked,
  grants to `authenticated` only. **There is no rider login surface.**
- Cross-admin isolation, non-admin refusal and owner-spoofing rejection are proven by
  `tests/sql/db-riders.test.ts` (9 cases) against a real Postgres.
- `product_variants` write access: repaired by
  `20261206120000_repair_product_variant_write_access.sql` — RLS-correct, security on.
  Never disabled anywhere in `supabase/migrations/`.
- Orders: the browser updates only RLS-permitted columns (`status`, CRM fields, rider
  display copies). Payment proof is never derived from those columns.

## 3. API surface

- Request bodies are size-bounded (`readBoundedJson`) and Zod-validated; unknown
  shapes get 400, not a stack trace.
- Responses are `Cache-Control: private, no-store` on settings/model routes.
- **No key ever reaches the browser**: `/api/ai/models` returns `providerConfigured`
  booleans only (test-enforced: `tests/ai-model-panel.test.ts` rejects credential-
  shaped row fields). FCM service-account JSON and provider keys stay server-side env.

## 4. Environment & secrets

- Secrets are read server-side only (`process.env` in route handlers / gateway).
  This review did not read, print or modify any Vercel env value.
- `NEXTVO_AI_ALLOW_PAID` must be exactly `"true"` (lowercase) before any paid model
  becomes eligible — a stray `"TRUE"` reads as no. Enforced in
  `registry.paidModelsAllowed` and re-checked in the model panel.

## 5. AI tool permissions

- Gateway: free-only eligibility, per-task model lists, sensitive tasks (briefing,
  analysis) never route to Gemini's free tier; budgets checked **before** any network
  call.
- Zenitsu executes owner-approved actions only through `nextvo_zenitsu_action_registry`
  - `nextvo_zenitsu_approvals`; approval ≠ execution (the audit table records
    allowed/denied/failed/succeeded).
- Model switching (new): test = one real completion, single attempt, no fallback
  substitution; save only after a green result; every change audited with
  `operation=model_switch`. Groq remains disabled.
- Product AI drafts fill fields; **publishing is an owner click** — AI cannot publish.

## 6. Untrusted content

- Supplier pages are fetched with a descriptive UA, reviewed in the import screen, and
  never executed as instructions; assessment lives in `assessSource`
  (`src/lib/ai-product-draft.ts`). No login/CAPTCHA/paywall/robots bypasses exist in
  this repo.
- Supplier-supplied text enters the product editor as data to review — it is not
  trusted into prompts as instructions.

## 7. Residual risks (honest list)

| Risk                           | State                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Duplicate payment webhook      | Server-side reference checks exist; no E2E against a live provider was run (no live payments allowed) — **verify on first test-mode transaction**. |
| `/pay/{slug}` storefront route | Does not exist yet; payment QR is a contract, not a working path (see STOREFRONT_CONTRACT.md §2).                                                  |
| Fish Audio / Tavily keys       | Present in Vercel env but unreachable/untested from this sandbox — features report "unavailable" honestly rather than pretending.                  |
| Push notifications (FCM)       | Code + tests merged (#32); **post-deploy E2E on a real device still required** before claiming push works.                                         |
| Rider-facing API               | Not built; until it exists riders have no data access at all (fail-closed).                                                                        |
