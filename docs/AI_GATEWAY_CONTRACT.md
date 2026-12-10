# NEXTVO AI Gateway — integration contract

**Version:** 1.2.0
**Status:** Gateway core implemented and tested. Zenitsu's admin chat endpoint is built
(**admin-only, not for the storefront**). HTTP endpoints for Nezuko are **not yet
deployed** — see §8.
**Audience:** the coding agent working on `AKIRA14-sys/dropshipping-storefront`, and any
future integrator.

This document is the only thing the storefront repository needs. It has no access to the
admin repository, so everything required to integrate is written down here.

---

## 1. What the gateway is

One server-side AI layer serving two agents:

| Agent       | Owner                 | Data it may see                                 |
| ----------- | --------------------- | ----------------------------------------------- |
| **Nezuko**  | storefront customers  | Public catalogue, the customer's own order      |
| **Zenitsu** | the NEXTVO owner only | Business records, revenue, customers, suppliers |

The gateway owns provider selection, free-only enforcement, fallback, budgets and usage
recording. An agent never chooses a provider or a model.

**Both agents share the provider infrastructure and nothing else.** Separate prompts,
separate permissions, separate conversation history, separate rate limits.

---

## 2. What is actually built today

Be precise about this when planning storefront work.

| Capability                                    | State                                                              |
| --------------------------------------------- | ------------------------------------------------------------------ |
| Provider adapters: NVIDIA, OpenRouter, Gemini | Implemented                                                        |
| Groq adapter                                  | Implemented but **disabled** by policy (no verified free endpoint) |
| Free-only enforcement                         | Implemented and tested                                             |
| Automatic fallback between providers          | Implemented and tested                                             |
| Per-task and daily budgets                    | Implemented and tested                                             |
| Per-attempt usage recording                   | Implemented (in-memory sink; database sink pending)                |
| Provider health check                         | Implemented                                                        |
| Admin drafting route using the gateway        | Live (`POST /api/products/ai-draft`)                               |
| **Public Nezuko chat endpoint**               | **Not built**                                                      |
| **Streaming endpoint**                        | **Not built**                                                      |
| **Voice session creation**                    | **Not built**                                                      |
| Fish Audio TTS adapter                        | **Not built**                                                      |

The storefront agent should build against §3–§6 and expect §8 to be delivered before
integration testing.

---

## 3. Roles and authentication

### 3.1 Two separate surfaces, never one with a flag

A customer request **must not** be able to reach admin tools by setting a header, a
query parameter or a body field. The separation is enforced by having two distinct
endpoints with different authentication, not by checking a role inside one handler.

### 3.2 Nezuko (customer)

- Authenticated by the **customer's Supabase session**, the same session the storefront
  already issues. No new auth system.
- An anonymous visitor may use Nezuko only through a route the storefront owns, using the
  storefront's own rate limiting.
- The gateway will not accept an agent id other than `nezuko` on this surface.

### 3.3 Zenitsu (owner)

- Authenticated by an **admin session** and verified with the same
  `isAuthorizedAdmin()` predicate the admin app uses (`app_metadata.is_admin` or an
  `admin` / `super_admin` role).
- Every tool call re-checks the permission server-side. A model cannot grant itself a
  tool by asking for it in a prompt.

---

## 4. Request and response shapes

The internal contract is defined in `src/lib/server/ai/types.ts` and is reproduced here so
the storefront can model its own client against it.

### 4.1 Request

```jsonc
{
  "task": "conversation", // see §4.2
  "agent": "nezuko", // server-assigned, not client-supplied
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "Do you have power banks under 20k?" },
  ],
  "json": false, // ask for a JSON object back
  "maxTokens": 900, // optional; a per-task default applies
  "temperature": 0, // optional; 0 unless the task needs variety
}
```

### 4.2 Tasks

| Task             | Used by                        | Typical max tokens | Routed to Gemini? |
| ---------------- | ------------------------------ | ------------------ | ----------------- |
| `conversation`   | Nezuko chat, Zenitsu chat      | 900                | Yes               |
| `product_draft`  | supplier text → product fields | 3000               | No (sensitive)    |
| `product_copy`   | listing copy from owner facts  | 2000               | Yes               |
| `briefing`       | morning/evening summary        | 1800               | **No**            |
| `analysis`       | business question answering    | 1800               | **No**            |
| `classification` | event importance               | 120                | Yes               |
| `translation`    | short text                     | 600                | Yes               |

`briefing` and `analysis` are marked sensitive and **never** route to Gemini, because
Gemini's free tier may use submissions to improve Google's products and those tasks
contain revenue figures and customer counts.

### 4.3 Success response

```jsonc
{
  "ok": true,
  "text": "...",
  "provider": "nvidia",
  "model": "nvidia/nemotron-3.5-lightning-30b-a3b",
  "latencyMs": 812,
  "attempts": [{ "provider": "nvidia", "model": "...", "latencyMs": 812, "ok": true }],
  "fallbackUsed": false,
}
```

`provider` and `model` are **what actually answered**, not what was requested. OpenRouter's
free router chooses its own model, so this field is the only truthful source.

### 4.4 Failure response

```jsonc
{
  "ok": false,
  "failure": "all_unavailable",
  "message": "All free AI providers are unavailable right now. Nothing was charged and nothing was changed.",
  "attempts": [{ "provider": "nvidia", "model": "...", "latencyMs": 30000, "ok": false, "failure": "timeout" }],
}
```

Failure classes and what the client should do:

| `failure`           | Meaning                                                | Client action                                   |
| ------------------- | ------------------------------------------------------ | ----------------------------------------------- |
| `no_eligible_model` | No provider key configured, or none free for this task | Show "AI unavailable", do not retry             |
| `budget_exhausted`  | A per-minute or daily limit was hit                    | Show the message; retry after the stated window |
| `all_unavailable`   | Every eligible provider failed                         | Retry with backoff                              |
| `timeout`           | Every attempt timed out                                | Retry with backoff                              |
| `invalid_output`    | The request itself was malformed                       | Do not retry; fix the call                      |
| `provider_error`    | Reserved                                               | Retry                                           |

Never inspect provider status codes directly. Use `failure`.

---

## 5. Guarantees the gateway makes

1. **No paid model is used unless the owner sets `NEXTVO_AI_ALLOW_PAID=true` exactly.**
   Any other value — `TRUE`, `True`, `true `, `yes`, `1` — means free-only. A caller can
   rely on this and does not need to check.
2. **Nothing is charged silently.** If every free provider fails, the result says so.
   There is no escalation to a paid model to make a request succeed.
3. **Budgets are checked before any provider is contacted.** A refused request produces
   zero provider traffic.
4. **Every attempt is recorded**, including failures, so a client can explain a slow
   response rather than guessing.
5. **Provider error bodies are never returned.** They can echo the prompt, which may
   contain supplier costs or customer data.
6. **Keys never leave the server.** No key appears in any response, log line or error.

---

## 6. What Nezuko may and may not do

**Permitted tools (planned, not yet built):**

- Search the public catalogue (`products` where `active = true`).
- Read a product's public fields, including `attributes.whats_in_the_box` and
  `attributes.how_to_use`.
- Read **only the requesting customer's own** orders.
- Explain delivery zones and fees from `shipping_zones`.

**Forbidden, permanently:**

- Any supplier name, cost, URL or reference price.
- `nextvo_admin_product_details` — contains supplier cost, sourcing price, internal notes.
- Any aggregate revenue, profit or margin figure.
- Any list of other customers.
- Any admin RPC (`nextvo_admin_*`).

This must be enforced by the tool implementation, not by the prompt. A prompt instruction
is a suggestion; a tool that does not exist is a guarantee.

---

## 7. Rate limiting and sessions

- Conversation sessions are identified by a server-issued `conversation_id`. The client
  stores it and returns it; the server validates it belongs to the caller.
- `conversation` has a limit of 15 calls per minute and 400 per day per agent by default.
  These are gateway budgets, not provider limits, and they are deliberately lower than any
  provider's.
- A client receiving `budget_exhausted` must show the message rather than retrying
  immediately.

---

## 8. Endpoints — current state and plan

**Today, the live AI endpoints are all admin-only.** A customer session will be rejected
by every one of them:

```
POST /api/products/ai-draft      admin session required   product copy
POST /api/zenitsu/chat           admin session required   owner's assistant, tool-using
GET  /api/cron/briefing          CRON_SECRET bearer only  scheduled briefing, no session
```

**Planned for Phase 2, not yet built.** The storefront agent should not integrate against
these until they exist:

```
POST /api/ai/nezuko/chat         customer session, non-streaming
POST /api/ai/nezuko/stream       customer session, SSE
POST /api/ai/voice/session       short-lived voice token
```

When they are built, their request shape will be exactly §4.1 and their response exactly
§4.3 or §4.4, with `agent` fixed server-side. `POST /api/zenitsu/chat` is the same gateway
with different tools, and is the closest working example of the loop a Nezuko endpoint
would use — though it is not a drop-in template, because Zenitsu's tools read business
records that a customer must never reach.

---

## 9. Environment variables

Set on the Vercel project that hosts the gateway (the admin project). Never in the
storefront bundle, never in an APK.

| Variable               | Required for            | Notes                                            |
| ---------------------- | ----------------------- | ------------------------------------------------ |
| `NVIDIA_API_KEY`       | Primary reasoning       | Free Endpoint models only                        |
| `GEMINI_API_KEY`       | Fallback, general tasks | Free tier is rate limited; may reuse submissions |
| `OPENROUTER_API_KEY`   | Last-resort fallback    | Uses the free-model router                       |
| `GROQ_API_KEY`         | Nothing yet             | Adapter exists; provider is disabled by policy   |
| `NEXTVO_AI_ALLOW_PAID` | Nothing yet             | Must be exactly `true` to permit paid models     |
| `FISH_API_KEY`         | Voice output (planned)  | Free model `s3-pro-free`                         |

The storefront needs **none** of these. It calls the gateway over HTTP.

---

## 10. Deployment requirements

- The gateway runs in the admin Next.js project (Node runtime, not Edge — the adapters
  use `AbortController` with long timeouts).
- A request may take up to the sum of per-attempt timeouts, so any route wrapping the
  gateway must declare `maxDuration` of at least 60 seconds.
- Provider health checks must not run on every request. They cost a real API call.

---

## 11. Versioning

This contract is versioned in its header. A breaking change to request or response shape
must increment the major version and be announced in the PR that makes it. Additive
fields do not require a version bump, and clients must ignore unknown fields.

---

## 10. Changelog

| Version | Change                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.2.0   | Morning and evening briefing cron documented. Reports the previous Lagos day (morning) or the day in progress (evening). Every briefing states its period and the time its data was read. |
| 1.1.0   | Zenitsu admin chat endpoint documented as live. Storage schema for conversations, approvals and AI usage added. No change to the request or response shape.                               |
| 1.0.0   | First published. Gateway core, provider order, failure classes, environment variables.                                                                                                    |
