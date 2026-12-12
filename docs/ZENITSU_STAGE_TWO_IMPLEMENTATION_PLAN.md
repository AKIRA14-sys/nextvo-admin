# ZENITSU Stage Two — implementation plan

Starting point: main `465a92f` (PR #28, supplier intelligence — preserved untouched).
Inspected before any change: `conversation.ts`, `tools.ts`, `supplier-tools.ts`,
`agent.ts`, `turn/route.ts`, call page, CallConsole, approvals stack
(`20261206140000` migration, `[id]` route, approvals page), call RPCs
(`20261207230000`: `nextvo_call_start/end/add_turn`), stock/schema stubs, existing tests.

## What inspection found

1. **Permission gap (the security fix).** `parseToolCalls()` validates a tool against
   `TOOL_DEFINITIONS` (does it exist) but never against the surface's `allowed` set;
   the converse loop then executes whatever parsed. The turn route passes a 6-tool set
   and the prompt lists only those, but a model returning disallowed JSON would run it.
2. **Call allow-list.** The turn route's set is inline, missing `catalog_summary`,
   supplier detail, import-review reads, crawler status, `request_approval` and any
   way to end the call. `end_current_call` does not exist. TTS runs unconditionally
   and success responses have no `ended` flag.
3. **Approvals.** Insert (`request_approval`), decide (`nextvo_zenitsu_decide_approval`,
   writes `decided_at`, admin-gated, pending-only), execution record, approvals page —
   all work. ZENITSU cannot read a decision back; there is no status read tool.
4. **Stock.** `products.stock_quantity` and `product_variants(stock_quantity, active, …)`
   exist; `low_stock_products` reads only product rows — no variant stock, no
   inconsistency detection, no "supplier stock ≠ store stock" label. Outstanding
   balances exist (`orders.balance_due_ngn`, `nextvo_admin_revenue_split.outstanding_ngn`)
   and are already surfaced through `revenue_summary`.
5. **Freshness/failure.** Every tool returns `read_at` and `data_available:false`
   (never 0/null) on failure — kept. `revenue_summary` (4 queries) and
   `order_status_breakdown` (2) run sequentially — parallelised. `catalog_summary`
   already parallel.
6. **`dataAvailable`** = no failed read AND a business tool succeeded. Supplier reads
   are excluded from the "business" set, so a successful supplier-only turn reports
   false — it will be widened to "a verified read tool succeeded" (still false for
   approval-only and no-tool turns, which existing tests pin).

## Changes

| Area            | File(s)                            | Change                                                                                                                                                                                                                                                                                                                  |
| --------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security        | `conversation.ts`, `tools.ts`      | `parseToolCalls(text, allowed)` returns `{name, args, permitted}`; converse refuses non-permitted tools with a distinct `refused` ToolResult and never executes them; `runTool` re-checks `context.allowed` (defence in depth).                                                                                         |
| Call allow-list | `conversation.ts`, `turn/route.ts` | Export deliberate `CALL_TOOLS` = 7 business reads + `get_supplier_product_details`, `get_product_import_reviews`, `get_crawler_status`, `request_approval`, `get_approval_requests`, `end_current_call`. Route imports it (same mechanism as chat).                                                                     |
| End call        | `tools.ts`, `turn/route.ts`        | New `end_current_call` (no args): session id only from server context, verify exists/owned/still active, reuse `nextvo_call_end` (reason `owner`, idempotent), record reason. Route: detect success → confirm `ended_at` → respond `ended:true`, skip TTS, skip final `add_turn` (RPC rejects turns on ended sessions). |
| Frontend        | call `page.tsx`, `CallConsole.tsx` | On OK response with `ended`: store the final reply, `endCall("owner")` (stops playback, mic, pending audio, recognition restarts), show "Zenitsu ended the call", never speak. Red End Call unchanged.                                                                                                                  |
| Approval read   | `tools.ts`                         | New `get_approval_requests` (chat + call): reads `nextvo_zenitsu_approvals` (status filter, default pending) incl. `decided_at`/`decision_note`/`executed_at`. ZENITSU still never executes an action.                                                                                                                  |
| Stock reads     | `tools.ts`                         | `low_stock_products` additionally reads active variant stock (parallel query) and flags product-vs-variant stock inconsistencies; labels NEXTVO stock as store stock only, never supplier availability. Failed variant read → honest "variant stock unavailable", product read still returned.                          |
| Performance     | `tools.ts`                         | `revenue_summary` and `order_status_breakdown` independent queries via `Promise.all`.                                                                                                                                                                                                                                   |
| Prompt          | `conversation.ts`                  | `dataAvailable` widened to any successful read tool; no-tool guard also matches supplier/import questions.                                                                                                                                                                                                              |

No schema change, no new migration, no provider/model change.

## Test mapping (14 required → one new file `tests/zenitsu-stage-two.test.ts` + updates)

1. stock reads — variant rows + issues from `low_stock_products`
2. catalogue summaries — counts + "not revenue" note
3. supplier product reads — `get_supplier_product_details` from stored source
4. supplier vs store stock — store tool carries the separation note; supplier tool never returns store stock
5. failed DB reads — `data_available:false`, error named, never 0
6. call permissions — `CALL_TOOLS` offered, chat-only crawl tool absent from call protocol
7. unauthorised tool rejection — converse + `runTool` refuse, supabase never touched
8. ending own call — active session → `nextvo_call_end("owner")`, `ended:true`
9. ending another session — RPC rejects (not owned) → failure; chat surface cannot call it at all
10. frontend stops audio/mic after AI hang-up — OK-path `payload.ended` branch ends the call before any `speak` (call page + CallConsole)
11. approval creation — pending insert, "NOT been performed"
12. approval visibility/status — `get_approval_requests` returns decided status; approvals page verifies the RPC's returned status
13. imports stay in review — prepare queues `pending` only; review PATCH never writes `products`
14. no purchase/refund without approval — no such tool exists; boundaries include supplier_purchase/issue_refund; no product-publishing tool

Updates to existing tests: `zenitsu-supplier-intelligence` (`parseToolCalls` new
signature), `zenitsu-call` (the call may _raise_ an approval request; it still cannot
decide one — no decide tool exists on any tool surface).

Verification: `npm run check:sw && format:check && lint && typecheck && test && build`.
Delivery: PR into `main`, not merged; no production SQL applied.
