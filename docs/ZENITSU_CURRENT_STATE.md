# ZENITSU — Current-state inspection and implementation plan

**Date of inspection:** 2026-12-06
**Repository:** `AKIRA14-sys/nextvo-admin` (branch `arena/bc2fb711-nextvo-admin`)
**Inspected at commit:** `c3e13a4`

Everything below was read from the repository. Nothing in this document is assumed.

---

## 1. What already exists

### 1.1 AI surface — much smaller than the brief assumes

| Item                     | Reality in this repo                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| AI provider adapter      | **One file:** `src/lib/server/nvidia.ts` (9.5 KB)                                                                      |
| Providers implemented    | **NVIDIA only.** No OpenRouter, Gemini, or Groq adapter exists.                                                        |
| Central gateway          | **Does not exist.** `nvidia.ts` is called directly by one route.                                                       |
| Shared provider contract | **Does not exist.** No `docs/AI_GATEWAY_CONTRACT.md`.                                                                  |
| Model IDs                | Hardcoded defaults `nvidia/nemotron-3.5-lightning-30b-a3b`, overridable by `NEXTVO_AI_MODEL` and `NEXTVO_AI_BASE_URL`. |
| AI usage of provider     | Exactly one consumer: `POST /api/products/ai-draft`                                                                    |
| Usage/monitoring         | **Absent.** No usage table, no latency metrics, no provider health checks.                                             |

`nvidia.ts` already contains three pieces worth keeping and generalising:

- `chatCompletion()` — bounded timeout via `AbortController`, never throws, maps failures to status codes, deliberately does not relay the provider's response body.
- `extractJsonObject()` — recovers JSON from a markdown fence or surrounding prose.
- `aiDraftSchema` / `readAiDraft()` — strict zod validation with **classified failures** (`truncated`, `shape`, `not_json`, `empty`).

That last part is the most valuable thing in the file and is the pattern the gateway should reuse.

### 1.2 Environment variables currently read

```
NEXT_PUBLIC_SUPABASE_URL              NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
NEXT_PUBLIC_SUPABASE_ANON_KEY         SUPABASE_SERVICE_ROLE_KEY
NVIDIA_API_KEY                        NEXTVO_AI_BASE_URL
NEXTVO_AI_MODEL                       CRON_SECRET
PAYSTACK_SECRET_KEY                   FLUTTERWAVE_SECRET_HASH
LOW_STOCK_ALERT_PHONE                 NEXT_PUBLIC_STOREFRONT_URL
NEXT_PUBLIC_STORE_NAME                NEXT_PUBLIC_STORE_CURRENCY
```

There is **no** `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `FISH_API_KEY`, or any Firebase/FCM variable.

### 1.3 Backend routes

```
/api/cron/low-stock        daily stock digest (Vercel cron, CRON_SECRET-gated)
/api/import                supplier URL import
/api/import/image          image copy into Storage
/api/notify/order          WhatsApp order notification
/api/payments/[provider]   Paystack + Flutterwave webhooks
/api/products/ai-draft     AI drafting (the only AI consumer)
/api/share/receive         PWA share target
```

`vercel.json` declares exactly one cron: `0 6 * * *` → `/api/cron/low-stock`.

### 1.4 Authentication and authorisation

- `src/lib/supabase/config.ts` → `isAuthorizedAdmin(user)` reads `app_metadata.is_admin` / `role` / `admin_role`.
- `src/middleware.ts` → `PROTECTED_PATHS` list guards 16 route prefixes.
- Two Supabase clients: an SSR cookie client for admin sessions, and `getSupabaseAdminClient()` (service role, server-only) used only by the payment webhook and cron.
- Database-side, 11 `SECURITY DEFINER` RPCs each begin with a `nextvo_is_admin()` check (`src/lib/supabase/admin.ts`, `supabase/admin-setup.sql`).

**Nobody can reach an admin route without a session.** The middleware and the RPC checks are both real and tested (`tests/middleware-paths.test.ts`, `tests/control-center-sql.test.ts`).

### 1.5 Database — what already answers the financial questions

The brief asks for verified revenue, pending payments excluded, refunds, profit. A large part of that already exists in SQL:

| Function / table                               | Returns                                        | Already correct?                              |
| ---------------------------------------------- | ---------------------------------------------- | --------------------------------------------- |
| `nextvo_verified_payments` (table)             | Payment rows written only by verified webhooks | Yes — this is the source of truth             |
| `nextvo_admin_verified_revenue(p_start,p_end)` | numeric                                        | Yes                                           |
| `nextvo_admin_verified_revenue_by_day(...)`    | (date, revenue)                                | Yes                                           |
| `nextvo_admin_order_totals(...)`               | (status, count)                                | Yes                                           |
| `nextvo_admin_verified_payment_count(...)`     | bigint                                         | Yes                                           |
| `nextvo_admin_customer_count()`                | bigint                                         | Yes                                           |
| `nextvo_payment_events` (table)                | raw provider events                            | Yes                                           |
| `nextvo_inventory_history` (table)             | stock movements                                | Yes                                           |
| `nextvo_product_audit` (table)                 | price changes                                  | Yes                                           |
| `nextvo_notification_log` (table)              | sent notifications                             | Yes                                           |
| `orders.payment_status`                        | **not** proof of payment                       | Documented as such in `src/types/database.ts` |

`src/lib/margin.ts` already models landed cost, currency conversion (`SUPPLIER_CURRENCIES`, `DEFAULT_RATES`, `parseRates`), and returns `{ known: false, reason }` rather than a fabricated number when a cost is missing. Profit reporting should reuse it, not reinvent it.

### 1.6 Notifications

- `nextvo_notification_log` table exists (order-scoped index).
- `src/lib/server/whatsapp.ts` → `readWhatsAppConfig`, `sendWhatsAppMessage`, template builders. Already used by `/api/notify/order` and `/api/cron/low-stock`.
- **No FCM, no push, no Android project anywhere in this repository.** No `.apk`, no `android/`, no Gradle files.

### 1.7 Android

**Nothing exists in this repository.** The brief describes an APK voice terminal. That is a separate deliverable in a separate repository, and it cannot be built or tested from here.

### 1.8 Storefront

Not accessible from this session. The brief itself acknowledges this. Anything Nezuko needs must be delivered as a written contract, not as code shared between repositories.

---

## 2. Gaps against the brief

| Brief requirement                                      | Status      | Note                                                      |
| ------------------------------------------------------ | ----------- | --------------------------------------------------------- |
| Multi-provider gateway (NVIDIA/OpenRouter/Gemini/Groq) | **Missing** | Only NVIDIA exists                                        |
| Provider fallback                                      | **Missing** | Single provider                                           |
| Usage/latency/error monitoring                         | **Missing** | No tables, no metrics                                     |
| Per-task + daily budgets                               | **Missing** | Only a 10/min RPC rate limit on one route                 |
| Zenitsu agent + personality                            | **Missing** | No agent concept exists                                   |
| Business intelligence tools                            | **Missing** | RPCs exist; nothing calls them for AI                     |
| Approval centre                                        | **Missing** | No approval table or screen                               |
| Event monitoring + prioritisation                      | **Missing** | No event table                                            |
| Morning/evening briefings                              | **Missing** | One daily cron exists (stock digest)                      |
| Fish Audio TTS                                         | **Missing** | No client                                                 |
| Voice/session infrastructure                           | **Missing** | Not started                                               |
| FCM + Android APK                                      | **Missing** | Not in this repo at all                                   |
| `docs/AI_GATEWAY_CONTRACT.md`                          | **Missing** | Must be written before the storefront agent can integrate |

---

## 3. What I will build, and in what order

The brief is roughly ten times the size of a single reviewable change. Building all of it in one commit would produce something nobody can verify, and the last three turns have already shown what untested surface area costs. So I am building it in phases, each of which is complete, tested and shippable on its own.

### Phase 1 — Central AI gateway (this turn)

The foundation everything else calls. Nothing user-visible except a working multi-provider router.

- `src/lib/server/ai/types.ts` — shared contracts (`AiTask`, `AiRequest`, `AiResult`, `ProviderId`).
- `src/lib/server/ai/providers/` — one adapter per provider:
  - `nvidia.ts` (wraps the existing client)
  - `openrouter.ts`
  - `gemini.ts` (different wire format — `generateContent`, not `chat/completions`)
  - `groq.ts` (adapter present, **disabled** by policy)
- `src/lib/server/ai/registry.ts` — model catalogue with per-model cost class and availability. **Free-only enforcement lives here** and refuses to route to anything not marked free.
- `src/lib/server/ai/gateway.ts` — task→model preference, genuine fallback across eligible providers, bounded retries, timeouts, classified errors.
- `src/lib/server/ai/usage.ts` — per-call usage records (provider, model, latency, tokens, outcome) plus per-task and daily budget checks.
- Refactor `/api/products/ai-draft` to call the gateway instead of `nvidia.ts` directly. **Its behaviour and tests must not change.**
- Tests: free-only enforcement, fallback order, all-providers-down, budget refusal, Groq ineligibility, timeout, classified errors.

### Phase 2 — Zenitsu agent core

- Agent definition (personality, instructions, allowed tools, permission level `ROUTINE`).
- Tool layer reading **existing** RPCs only (`nextvo_admin_verified_revenue`, `nextvo_admin_order_totals`, …). No new SQL for things that already exist.
- Conversation storage and admin-only API routes.
- Chat UI in the admin shell.

### Phase 3 — Events, briefings, approvals

- Event table + idempotent ingestion (registrations, orders, payments, stock).
- Deduplication, quiet hours, call-frequency caps.
- Morning/evening cron at `Africa/Lagos`.
- Approval centre: request → approve/reject → audited execution.
- Tests for every financial rule in the brief §9.

### Phase 4 — Voice

- Fish Audio adapter (`s2.1-pro-free`, configurable `reference_id`, no invented voice ID).
- STT recommendation only — **not activated**, provider undecided and paid services need approval.
- Speech endpoints, callable by the APK.

### Phase 5 — Contract + Android hand-off

- `docs/AI_GATEWAY_CONTRACT.md` for the storefront agent.
- FCM/APK backend endpoints (device registration, revocation) plus a written build specification, since the APK itself cannot be built here.

---

## 4. Decisions I am making now, and why

1. **Reuse, do not duplicate.** `nextvo.ts`'s validation and classification logic moves into the gateway rather than being reimplemented beside it.
2. **The free-only rule is code, not documentation.** The registry marks each model `free | paid`, and the gateway will refuse a paid model unless `NEXTVO_AI_ALLOW_PAID=true` is explicitly set. A test proves it.
3. **No new financial SQL.** Verified revenue, order totals and customer counts already exist as admin-guarded RPCs. Zenitsu calls them. Reinventing them would be exactly the duplication the brief forbids.
4. **No agent may claim an action it did not take.** Tool results are returned to the model as data; the model cannot assert success the backend did not confirm. Enforced by the tool-result contract, not by prompt wording.
5. **Android and FCM cannot be completed here.** I will build the backend side and write the specification. I will not claim a working APK.

## 5. What I will not do without approval

- Apply any migration to the live database.
- Create the APK or claim it works.
- Activate any paid provider, model or speech service.
- Invent a Fish Audio `reference_id`.
- Enable Groq (no verified zero-cost endpoint).

## 6. Honest sizing

| Phase | Realistic scope                                                  |
| ----- | ---------------------------------------------------------------- |
| 1     | Substantial, self-contained, fully testable here                 |
| 2     | Substantial; depends on Phase 1                                  |
| 3     | Large; the approval centre is its own screen                     |
| 4     | Small adapter, but untestable without a real Fish Audio key      |
| 5     | Documentation + backend; APK is out of scope for this repository |

I am starting with Phase 1 and will report actual test results at the end of it.
