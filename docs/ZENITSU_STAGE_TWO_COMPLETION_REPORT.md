# ZENITSU Stage Two — completion report

**PR:** #29 → `main` (OPEN, not merged) · **Branch:** `arena/95290068-nextvo-admin` ·
**Base:** `465a92f` (PR #28, supplier intelligence — preserved untouched) ·
**Commit:** `89ceb86` — 11 files, +1,370 / −131.

Definition of done, checked: ZENITSU reads real NEXTVO inventory and supplier records,
authorised tools work during voice calls, it ends its own call cleanly, and it creates
approval requests the owner can review — with no power to spend money or publish
products.

---

## 1. Files changed

| File                                            | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/server/zenitsu/conversation.ts`        | **Security fix**: `parseToolCalls(text, allowed)` judges each requested tool against the surface's set (`permitted`/`refusal`), refused requests become explicit refusal results, `runToolsParallel` carries `allowed` + `callSessionId`; new exported `CALL_TOOLS`; `READ_TOOLS` derived from definitions for `dataAvailable`; supplier/import/crawler terms added to the no-tool guard; `runZenitsuTurn` returns `toolResults` and accepts `callSessionId`. |
| `src/lib/server/zenitsu/tools.ts`               | `ToolResult.refused`, `ToolContext.allowed`/`callSessionId`, permission gate at the top of `runTool`; new tools `get_approval_requests`, `end_current_call` (definitions + handlers); `low_stock_products` extended with variant stock + stock-inconsistency detection (parallel reads, honest degradation); `revenue_summary` 4 reads and `order_status_breakdown` 2 reads parallelised.                                                                     |
| `src/app/api/zenitsu/call/turn/route.ts`        | Uses `CALL_TOOLS` (was an inline six-tool list), passes `callSessionId`; on a successful `end_current_call` re-reads the session, responds `ended: true` + `end_reason` + `endMessage`, returns `voice: {generated: false}`, skips TTS and the final `nextvo_call_add_turn` (the RPC rejects turns on ended sessions by design).                                                                                                                              |
| `src/app/(admin)/zenitsu/call/page.tsx`         | Success-path `ended` handling: records the final reply, `endCall("owner")` (stops player, mic, pending audio, recognition restarts, blocks restarts), shows a hang-up message with the ended state, returns before any `speak`; honours `showWrittenResponsesDuringCalls` (Stage One gap) with an explained hidden state; resets on start/adopt.                                                                                                              |
| `src/components/zenitsu/CallConsole.tsx`        | Same success-path `ended` handling for the chat screen's call console.                                                                                                                                                                                                                                                                                                                                                                                        |
| `tests/zenitsu-stage-two.test.ts`               | **New — 17 tests** covering the 14 required behaviours (below).                                                                                                                                                                                                                                                                                                                                                                                               |
| `tests/zenitsu-agent.test.ts`                   | Write-shaped tools list updated: `request_approval`, `end_current_call`, `prepare_product_import` — each still records/ends, never acts.                                                                                                                                                                                                                                                                                                                      |
| `tests/zenitsu-briefing.test.ts`                | Failure-path stub now models the full client (reads run in parallel).                                                                                                                                                                                                                                                                                                                                                                                         |
| `tests/zenitsu-call.test.ts`                    | Call contract updated: `allowed: CALL_TOOLS`, `callSessionId: sessionId`; the call may _raise_ approvals but no tool surface reaches `nextvo_zenitsu_decide_approval` (asserted across all four server files).                                                                                                                                                                                                                                                |
| `tests/zenitsu-supplier-intelligence.test.ts`   | `parseToolCalls` new signature; unknown names kept as refusals; permission refusal asserted per surface.                                                                                                                                                                                                                                                                                                                                                      |
| `docs/ZENITSU_STAGE_TWO_IMPLEMENTATION_PLAN.md` | Pre-change inspection report (written before any code, as required).                                                                                                                                                                                                                                                                                                                                                                                          |

## 2. Tools added / connected

**Added (2):**

- `get_approval_requests` (read, chat + call) — reads `nextvo_zenitsu_approvals` with
  status filter (default `pending`): `status`, `requested_at`, `decided_at`,
  `decided_by`, `decision_note`, `executed_at`. This closes the workflow loop:
  request → store → approval centre → owner decides via
  `nextvo_zenitsu_decide_approval` → **ZENITSU reads the decision back**.
- `end_current_call` (prepare, call only) — ends the session the server holds.

**Connected / re-scoped:**

- Call allow-list `CALL_TOOLS` = `revenue_summary`, `order_status_breakdown`,
  `customer_registrations`, `low_stock_products`, `top_products`,
  `orders_needing_attention`, `catalog_summary`, `get_supplier_product_details`,
  `get_product_import_reviews`, `get_crawler_status`, `request_approval`,
  `get_approval_requests`, `end_current_call`. Web search, crawling, discovery,
  matching, comparison and `prepare_product_import` deliberately stay chat-only.
- `CHAT_TOOLS` unchanged (19 tools) — same enforcement mechanism, different set.

## 3. DB functions reused (no duplicates created)

- `nextvo_call_end(uuid, text)` — end reason validated (`owner|timeout|error|network`),
  ownership-scoped (`admin_id = auth.uid()`), idempotent (`coalesce(ended_at, now())`).
- `nextvo_call_add_turn` — still used for owner and (when live) ZENITSU turns.
- `nextvo_zenitsu_decide_approval(uuid, boolean, text)` — owner decisions, unchanged,
  reachable only from the approvals page.
- Stage One supplier tables/functions and `nextvo_crawler_rate_allow` — untouched.
- BI RPCs (`nextvo_admin_verified_revenue`, `nextvo_admin_order_totals`,
  `nextvo_admin_revenue_split`, `nextvo_admin_top_products`,
  `nextvo_admin_list_customers`) — unchanged; outstanding balances continue to flow
  from `orders.balance_due_ngn` / `revenue_split.outstanding_ngn`.

## 4. New migration

**None.** No SQL was written or applied; the report contains no production migration
to review. Everything reuses migrations already applied
(`20261211100000` supplier intelligence, `20261206140000` approvals,
`20261207230000` calls, `20261207120000` revenue accuracy).

## 5. Tests executed + results

All commands run in this checkout, none reported unexecuted:

| Command                | Result                                                                         |
| ---------------------- | ------------------------------------------------------------------------------ |
| `npm run check:sw`     | ✅ pass                                                                        |
| `npm run format:check` | ✅ pass                                                                        |
| `npm run lint`         | ✅ pass — 0 errors (1 pre-existing warning in `ai-gateway.test.ts`, untouched) |
| `npm run typecheck`    | ✅ pass                                                                        |
| `npm test`             | ✅ **875 pass / 0 fail** (Stage One: 858; net +17)                             |
| `npm run build`        | ✅ compiled, 33/33 pages                                                       |

The 14 required cases (in `tests/zenitsu-stage-two.test.ts`, 17 tests):

1. **Stock reads** — product rows + variant stock + flagged product/variant
   inconsistency, freshness stamp present.
2. **Catalogue summaries** — real counts, "not sales" note.
3. **Supplier product reads** — stored listing price/MOQ/source URL + untrusted-data
   label.
4. **Supplier vs store stock** — store read labels itself as NEXTVO stock with
   "supplier availability is separate"; supplier read carries a source status and
   invents no warehouse quantity.
5. **Failed DB reads** — `data_available:false`, real error named, `data` absent
   (never 0).
6. **Call permissions** — call system prompt offers `CALL_TOOLS` and withholds
   crawl/web-search/prepare-import; chat still offers them and withholds
   `end_current_call`.
7. **Unauthorised tool rejection** — converse-level: withheld tool → refusal result,
   exploding DB client untouched; `runTool`-level: same gate, defence in depth.
8. **Ending own call** — server session id (model's `session_id` argument ignored),
   `nextvo_call_end` with reason `owner`, `ended: true`; repeat call safe
   (`already_ended`, no second RPC).
9. **Ending another session** — row not owned → "does not exist" failure, RPC never
   reached; chat surface → tool withheld, refusal, DB untouched.
10. **Frontend stops audio/mic after AI hang-up** — both surfaces: success path checks
    `payload.ended`, calls `endCall("owner")` and returns before `speak`; teardown
    stops player + mic, drops pending audio, blocks restarts; page shows the message.
11. **Approval creation** — insert is `status: "pending"`, cost recorded, result says
    "NOT been performed".
12. **Approval visibility/status** — read-back returns `decided_at`/`decision_note`;
    approvals page verifies the RPC's returned status; decide RPC absent from every
    tool surface.
13. **Imports stay in review** — queue read defaults to `pending`; review route never
    touches `products` (only `handed_off`/`rejected` accepted); prepare tool's own
    result says "Nothing was published, nothing was ordered".
14. **No purchase/refund without approval** — no tool name performs
    purchase/refund/publish/price/payment changes; `APPROVAL_REQUIRED` contains
    `supplier_purchase`, `issue_refund`, `publish_product`, `change_prices`,
    `send_payment`; `request_approval` available on chat **and** call.

Plus: the dedicated call page honours `showWrittenResponsesDuringCalls`
(Stage One gap closed).

## 6. Remaining limitations

- **The final "call ended" reply is not persisted to the transcript.**
  `nextvo_call_add_turn` refuses turns on an ended session (by design), so the closing
  line exists in the API response and on screen, but the stored transcript's last
  entry is the owner's final words; `ended_reason = owner` is recorded on the session.
- **`dataAvailable` for supplier-only turns now reads true** — accurate ("a verified
  read happened") but the chip says "Live data"; the reply's own wording (from tool
  notes) is what distinguishes supplier records from revenue.
- **Variant inconsistency detection is capped** — a scan beyond 500 active variants
  reports "issues not computed" instead of guessing from a partial scan.
- **`customer_registrations` still pages 200 rows** (pre-existing): the count can be a
  lower bound, and the tool says so.
- **Approval execution remains out of scope**: an approved request is shown as
  approved + not executed; nothing in this stage performs the action, by design.
- **TTS after hang-up** is skipped only when the response confirms `ended`; a Fish
  failure mid-call still degrades to text (unchanged, pre-existing behaviour).

## 7. Purchasing and publication — approval-controlled (confirmed)

- No tool in `TOOL_DEFINITIONS` can purchase, order, refund, pay, publish, or change
  a price — asserted by test against the full catalogue.
- Supplier purchases, refunds/payments, customer commitments, product publication,
  price changes and security/payment setting changes are all in
  `APPROVAL_REQUIRED_ACTIONS`; ZENITSU may prepare, explain cost
  (`estimated_cost_ngn`) and file `request_approval`, and may now _read_ the owner's
  decision — it can never execute the action, not because it filed a request, nor
  because the model claims approval.
- **No automatic supplier purchasing and no automatic product publication exist in
  this stage.**
