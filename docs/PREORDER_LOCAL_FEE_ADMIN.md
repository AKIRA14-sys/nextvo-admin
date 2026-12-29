# Admin deferred local delivery fee

## Delivery status

This is the Admin-side implementation only. The proposed Storefront migrations 017–019
are not present in this repository, and no Storefront repository was accessed. No local
SQL harness, migration, production deployment, live Paystack transaction, or live
Storefront verification was performed in this workspace. The five database objects below
are integration targets, not objects created by this change.

## Admin interface and server integration

- `PreorderLocalFeePanel` is mounted on both order-detail surfaces. The general order
  surface hides only the optional missing-prerequisite state; the dedicated pre-order
  surface reports it explicitly.
- The panel shows `pending`, `requested`, `paid`, or `cancelled`, the fee amount when
  known, whether every recorded pre-order item has arrived in Nigeria (later fulfilment
  states count), database readiness, request/payment timestamps, Paystack references,
  verified payment status, and allowlisted fulfilment events.
- Requesting requires an explicit checkbox and a strict `{ action: "request", confirmed: true }`
  payload. Cancellation has its own confirmation and is blocked for paid, in-progress,
  duplicate, or unrecognised states.
- The API uses `getSupabaseServerClient()` and `isAuthorizedAdmin()` for GET and POST.
  Every RPC uses the signed-in Admin session, never the service-role client.
- The request path calls `nextvo_preorder_order_ready_for_local_fee` and refuses to write
  unless it returns an explicit true. Both write paths re-read the database and do not
  report success unless the expected state is visible.
- Payment verification comes only from a matching Paystack provider/reference in the
  existing `nextvo_verified_payments` ledger on the same order. A fee-row `verified`
  status without that ledger match remains unverified. A `paid_at` timestamp, a request
  marked paid, or the order's client-reported payment field does not count as verified.
- The fee response is constructed from an allowlist. It does not return order rows,
  supplier records, supplier costs, event `detail`, actor IDs, or tracking data.

## Proposed database integration targets

| Object                                                   | Use                                             |
| -------------------------------------------------------- | ----------------------------------------------- |
| `preorder_local_fee_requests`                            | Admin-scoped fee request history                |
| `preorder_local_fee_payments`                            | Admin-scoped Paystack payment/reference history |
| `nextvo_preorder_order_ready_for_local_fee(uuid)`        | Authoritative readiness check                   |
| `nextvo_admin_request_preorder_local_fee(uuid, boolean)` | Confirmed request creation                      |
| `nextvo_admin_cancel_preorder_local_fee(uuid, boolean)`  | Confirmed unpaid-request cancellation           |

The actual column and RPC return contracts were unavailable, so they are **not claimed
here**. The adapter recognizes `order_id`, `id`, `status`, `created_at`, `updated_at`,
`requested_at`, `cancelled_at`/`canceled_at`, `request_id`, `provider`,
`payment_reference`/`paystack_reference`/`reference`, `amount_ngn`/`fee_amount_ngn`/
`local_delivery_fee_ngn`/`amount`, `currency_code`/`currency`, and
`verified_at`/`paid_at` as semantic fields. The readiness RPC must return a boolean or
an object containing an explicit boolean `ready`, `is_ready`, `order_ready`, or `result`.
A refused or unrecognised readiness response is treated as unknown and disables writing.
The two proposed fee tables are read server-side only because their exact column
contract is unavailable; raw rows are never returned to the browser.

## Required database and payment prerequisites

1. Deploy the proposed tables/functions with their **actual** contracts and verify the
   recognized fields above, or update the adapter to the confirmed contract. Do not
   substitute replacement tables or functions.
2. Grant Admin-only `SELECT` on the two fee tables and the existing
   `nextvo_verified_payments` ledger, and `EXECUTE` on all three RPCs to the appropriate
   authenticated role. Revoke public/anon access. The database
   `nextvo_is_admin()` check and the Admin app-metadata check must agree; existing RLS on
   orders, item fulfilment, and fulfilment events must remain intact.
3. Make readiness, request, and cancellation atomic in the database. The request RPC
   must recheck readiness and `p_confirm`, enforce one active request (a partial unique
   index or equivalent is required for races), and refuse duplicates. The cancel RPC
   must recheck `p_confirm`, one active request, and that no verified or in-progress
   payment exists. Application prechecks are not a substitute for these database guards.
4. Configure the trusted Paystack verification/update path. It must write the fee payment
   row and a matching `nextvo_verified_payments` row on the same order with the same
   Paystack provider/reference, setting `status = 'verified'` only after Paystack
   verification and recording the verification timestamp. It must never use
   `orders.payment_status` as proof of payment. If the intended design instead treats the
   proposed fee payment table as the sole verification authority, that contract must be
   reviewed and the adapter changed explicitly; it is not silently trusted here.
5. Preserve the existing append-only fulfilment event history and its timestamps. The
   Admin panel reads only `id`, `order_item_id`, `event_type`, `from_status`, `to_status`,
   `actor_kind`, and `created_at` from that history.

## Verification performed

- `node --import tsx --test tests/preorder-local-fee.test.ts` — **19/19 passed**.
- `node --import tsx --test tests/*.test.ts` — **1,063 tests passed, 0 failed, 38 suites**.
  This is the non-SQL suite; `npm test` was deliberately **not run locally** because it
  includes the SQL harness.
- GitHub CI note: the existing `.github/workflows/ci.yml` invokes `npm test` (including
  `tests/sql`) on GitHub-hosted PR runners. Both CI jobs and the Vercel checks passed.
  Those CI results are reported separately; they are not a local SQL run or live
  Storefront verification.
- `npm run typecheck` — passed.
- `npm run lint` — **0 errors**, one pre-existing warning at
  `tests/ai-gateway.test.ts:13:52` for unused `ProviderResult`.
- `npm run format:check` — passed.
- `npm run check:sw` — passed.
- `npm run build` — passed with Next.js 15.5.29; the new local-fee API route was included.

## Exact fee-delivery files

- `src/lib/preorder-local-fee.ts` (new)
- `src/lib/server/preorder-local-fee.ts` (new)
- `src/components/PreorderLocalFeePanel.tsx` (new)
- `src/app/api/preorders/orders/[id]/local-fee/route.ts` (new)
- `src/app/(admin)/preorders/orders/[id]/page.tsx` (modified)
- `src/app/(admin)/orders/[id]/page.tsx` (modified)
- `tests/preorder-local-fee.test.ts` (new)
- `docs/PREORDER_LOCAL_FEE_ADMIN.md` (new)

No SQL migration or replacement fulfilment foundation is included. The pre-existing
dirty workspace and product-save remediation are not part of this fee delivery.
