import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildPreorderLocalFeeState,
  isVerifiedPreorderLocalFeePayment,
  type PreorderLocalFeeFulfilmentEvent,
  type PreorderLocalFeePayment,
  type PreorderLocalFeeRequest,
  type PreorderLocalFeeState,
} from "@/lib/preorder-local-fee";

/**
 * Server-only integration with the proposed Storefront deferred-fee objects.
 *
 * No replacement table or function is defined here. The signed-in Admin session is
 * passed to every call so the database's own nextvo_is_admin(), RLS and RPC checks
 * remain in force. The two fee tables are read server-side only; the response is
 * rebuilt from the allowlisted fields below and is never a raw database row.
 */

export const PREORDER_LOCAL_FEE_RPC = {
  readiness: "nextvo_preorder_order_ready_for_local_fee",
  request: "nextvo_admin_request_preorder_local_fee",
  cancel: "nextvo_admin_cancel_preorder_local_fee",
} as const;

export const PREORDER_LOCAL_FEE_TABLES = {
  requests: "preorder_local_fee_requests",
  payments: "preorder_local_fee_payments",
} as const;

export type PreorderLocalFeeServiceResult =
  | { ok: true; fee: PreorderLocalFeeState }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      fee?: PreorderLocalFeeState;
    };

type DbError = { code?: string; message?: string };
type Row = Record<string, unknown>;

function asRow(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function firstValue(row: Row, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return null;
}

function textValue(value: unknown, maxLength = 200): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text.slice(0, maxLength) : null;
}

function textAt(row: Row, keys: readonly string[], maxLength = 200): string | null {
  return textValue(firstValue(row, keys), maxLength);
}

function timestampAt(row: Row, keys: readonly string[]): string | null {
  return textAt(row, keys, 100);
}

function amountAt(row: Row): number | null {
  const value = firstValue(row, ["amount_ngn", "fee_amount_ngn", "local_delivery_fee_ngn", "amount"]);
  const amount = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function normalizeRequestStatus(value: unknown): string {
  const status =
    textValue(value, 60)
      ?.toLowerCase()
      .replace(/^canceled$/, "cancelled") ?? "unknown";
  return ["pending", "requested", "paid", "cancelled", "open", "active"].includes(status) ? status : "unknown";
}

function normalizePaymentStatus(value: unknown): string {
  const status =
    textValue(value, 60)
      ?.toLowerCase()
      .replace(/^canceled$/, "cancelled") ?? "unknown";
  return [
    "pending",
    "processing",
    "initiated",
    "awaiting_payment",
    "verified",
    "paid",
    "success",
    "successful",
    "unverified",
    "failed",
    "cancelled",
    "refunded",
  ].includes(status)
    ? status
    : "unknown";
}

function sameOrder(row: Row, orderId: string): boolean {
  const rowOrder = textAt(row, ["order_id"], 100);
  return rowOrder === null || rowOrder.toLowerCase() === orderId.toLowerCase();
}

function normalizeRequest(rowValue: unknown, orderId: string, index: number): PreorderLocalFeeRequest | null {
  const row = asRow(rowValue);
  if (!sameOrder(row, orderId)) return null;
  const id = textAt(row, ["id"], 100);
  const createdAt = timestampAt(row, ["created_at"]);
  return {
    id: id ?? `request-row-${index + 1}`,
    orderId,
    amountNgN: amountAt(row),
    // A row without its identity cannot safely authorize a duplicate/cancel decision.
    status: id ? normalizeRequestStatus(firstValue(row, ["status"])) : "unknown",
    active: false,
    requestedAt: timestampAt(row, ["requested_at"]) ?? createdAt,
    createdAt,
    updatedAt: timestampAt(row, ["updated_at"]),
    cancelledAt: timestampAt(row, ["cancelled_at", "canceled_at"]),
  };
}

function matchingLedgerPayment(row: Row, ledgerRows: readonly Row[]): Row | null {
  const provider = textAt(row, ["provider", "payment_provider"], 40)?.toLowerCase();
  const reference = textAt(row, ["payment_reference", "paystack_reference", "reference"], 200);
  if (provider !== "paystack" || !reference) return null;
  return (
    ledgerRows.find((candidate) => {
      const ledgerProvider = textAt(candidate, ["provider", "payment_provider"], 40)?.toLowerCase();
      const ledgerReference = textAt(candidate, ["payment_reference", "reference"], 200);
      return ledgerProvider === "paystack" && ledgerReference === reference;
    }) ?? null
  );
}

function normalizePayment(
  rowValue: unknown,
  orderId: string,
  index: number,
  ledgerRows: readonly Row[],
): PreorderLocalFeePayment | null {
  const row = asRow(rowValue);
  if (!sameOrder(row, orderId)) return null;
  const id = textAt(row, ["id"], 100);
  const rawProvider = textAt(row, ["provider", "payment_provider"], 40)?.toLowerCase();
  const provider = rawProvider === "paystack" ? "paystack" : "unknown";
  const feeStatus = id ? normalizePaymentStatus(firstValue(row, ["status"])) : "unknown";
  const ledgerRow = matchingLedgerPayment(row, ledgerRows);
  const ledgerStatus = ledgerRow ? normalizePaymentStatus(firstValue(ledgerRow, ["status"])) : null;
  // nextvo_verified_payments is the payment truth. A fee row claiming verified
  // without a matching verified ledger row is explicitly unverified, not paid.
  const verified = Boolean(id && ledgerRow && isVerifiedPreorderLocalFeePayment(ledgerStatus));
  const status = !id
    ? "unknown"
    : verified
      ? "verified"
      : ledgerRow
        ? (ledgerStatus ?? "unknown")
        : feeStatus === "verified"
          ? "unverified"
          : feeStatus;
  const currency = textAt(row, ["currency_code", "currency"], 8)?.toUpperCase() ?? "NGN";
  return {
    id: id ?? `payment-row-${index + 1}`,
    requestId: textAt(row, ["request_id", "local_fee_request_id"], 100),
    orderId,
    provider,
    // Never accidentally present another provider's reference as a Paystack one.
    paymentReference:
      provider === "paystack" ? textAt(row, ["payment_reference", "paystack_reference", "reference"], 200) : null,
    amountNgN: amountAt(row),
    currencyCode: currency,
    status,
    verified,
    createdAt: timestampAt(row, ["created_at"]),
    // Only the existing verified ledger can supply this verification timestamp.
    verifiedAt: verified && ledgerRow ? timestampAt(ledgerRow, ["verified_at"]) : null,
  };
}

function normalizeFulfilmentEvent(rowValue: unknown, index: number): PreorderLocalFeeFulfilmentEvent {
  const row = asRow(rowValue);
  return {
    id: textAt(row, ["id"], 100) ?? `event-row-${index + 1}`,
    orderItemId: textAt(row, ["order_item_id"], 100),
    eventType: textAt(row, ["event_type"], 80) ?? "unknown",
    fromStatus: textAt(row, ["from_status"], 80),
    toStatus: textAt(row, ["to_status"], 80),
    actorKind: textAt(row, ["actor_kind"], 40),
    createdAt: timestampAt(row, ["created_at"]),
    // detail, actor_id and every supplier/tracking field are intentionally not read.
  };
}

/** Accept only an explicit boolean readiness answer, including common RPC wrappers. */
function readinessValue(value: unknown, depth = 0): boolean | null {
  if (typeof value === "boolean") return value;
  if (depth > 2 || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = asRow(value);
  if (row.ok === false || row.success === false || (row.error !== undefined && row.error !== null)) return null;
  for (const key of ["ready", "is_ready", "order_ready", "result"]) {
    if (typeof row[key] === "boolean") return row[key];
  }
  for (const key of ["data", "result"]) {
    if (row[key] && typeof row[key] === "object") {
      const nested = readinessValue(row[key], depth + 1);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function isMissingObject(error: DbError): boolean {
  return ["PGRST202", "42883", "42P01", "42703"].includes(error.code ?? "");
}

function databaseFailure(
  error: DbError,
  fallbackCode: string,
  operation: "read" | "write" = "read",
): { status: number; code: string; error: string } {
  if (error.code === "42501") {
    return { status: 403, code: "FEE_PERMISSION_DENIED", error: "Administrator access required." };
  }
  if (isMissingObject(error)) {
    return {
      status: 503,
      code: "FEE_PREREQUISITES_MISSING",
      error: "The deferred local delivery fee database prerequisites are not installed or have a different contract.",
    };
  }
  return {
    status: 500,
    code: fallbackCode,
    error:
      operation === "write"
        ? "The database could not complete the fee change. Refresh before retrying."
        : "The deferred local delivery fee could not be loaded. Refresh and try again.",
  };
}

function failure(
  status: number,
  code: string,
  error: string,
  fee?: PreorderLocalFeeState,
): PreorderLocalFeeServiceResult {
  return { ok: false, status, code, error, ...(fee ? { fee } : {}) };
}

function rpcRefused(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const row = asRow(data);
  return row.ok === false || row.success === false || (row.error !== undefined && row.error !== null);
}

async function rpcWrite(
  supabase: SupabaseClient,
  name: string,
  orderId: string,
): Promise<{ data: unknown; error: DbError | null }> {
  const result = await supabase.rpc(name, { p_order_id: orderId, p_confirm: true });
  return { data: result.data, error: (result.error as DbError | null) ?? null };
}

/**
 * Read a sanitized fee view. The readiness RPC is allowed to be unavailable for a
 * cancellation read; its absence always makes databaseReady null and disables request.
 */
export async function readPreorderLocalFee(
  supabase: SupabaseClient,
  orderId: string,
): Promise<PreorderLocalFeeServiceResult> {
  try {
    // Only the id is read from orders. No order row, supplier field, or event detail
    // is included in the fee response.
    const orderResult = await supabase.from("orders").select("id").eq("id", orderId).maybeSingle();
    if (orderResult.error) {
      const failureInfo = databaseFailure(orderResult.error as DbError, "FEE_ORDER_READ_FAILED");
      return failure(failureInfo.status, failureInfo.code, failureInfo.error);
    }
    if (!orderResult.data) return failure(404, "ORDER_NOT_FOUND", "Order not found.");

    const [readinessResult, requestsResult, paymentsResult, verifiedPaymentsResult, fulfilmentResult, eventsResult] =
      await Promise.all([
        supabase.rpc(PREORDER_LOCAL_FEE_RPC.readiness, { p_order_id: orderId }),
        // The proposed column contract is unavailable in this repository. Read only
        // these two fee tables server-side, then project an allowlist below; never
        // return these rows verbatim. Do not broaden this to supplier/order tables.
        supabase
          .from(PREORDER_LOCAL_FEE_TABLES.requests)
          .select("*")
          .eq("order_id", orderId)
          .order("created_at", { ascending: false }),
        supabase
          .from(PREORDER_LOCAL_FEE_TABLES.payments)
          .select("*")
          .eq("order_id", orderId)
          .order("created_at", { ascending: false }),
        supabase
          .from("nextvo_verified_payments")
          .select("provider,payment_reference,status,verified_at")
          .eq("order_id", orderId),
        supabase
          .from("nextvo_order_item_fulfilment")
          .select("order_item_id,fulfilment_type,status")
          .eq("order_id", orderId),
        supabase
          .from("nextvo_order_fulfilment_events")
          .select("id,order_item_id,event_type,from_status,to_status,actor_kind,created_at")
          .eq("order_id", orderId)
          .order("created_at", { ascending: false })
          .limit(50),
      ]);

    for (const [result, code] of [
      [requestsResult, "FEE_REQUESTS_READ_FAILED"],
      [paymentsResult, "FEE_PAYMENTS_READ_FAILED"],
      [verifiedPaymentsResult, "FEE_VERIFIED_PAYMENTS_READ_FAILED"],
      [fulfilmentResult, "FEE_FULFILMENT_READ_FAILED"],
      [eventsResult, "FEE_EVENTS_READ_FAILED"],
    ] as const) {
      if (result.error) {
        const failureInfo = databaseFailure(result.error as DbError, code);
        return failure(failureInfo.status, failureInfo.code, failureInfo.error);
      }
    }

    const requests = ((requestsResult.data ?? []) as unknown[])
      .map((row, index) => normalizeRequest(row, orderId, index))
      .filter((row): row is PreorderLocalFeeRequest => row !== null);
    const ledgerRows = ((verifiedPaymentsResult.data ?? []) as unknown[]).map((row) => asRow(row));
    const payments = ((paymentsResult.data ?? []) as unknown[])
      .map((row, index) => normalizePayment(row, orderId, index, ledgerRows))
      .filter((row): row is PreorderLocalFeePayment => row !== null);
    const fulfilment = (fulfilmentResult.data ?? []) as { fulfilment_type?: unknown; status?: unknown }[];
    const fulfilmentEvents = ((eventsResult.data ?? []) as unknown[]).map(normalizeFulfilmentEvent);

    const readinessError = readinessResult.error as DbError | null;
    const databaseReady = readinessError ? null : readinessValue(readinessResult.data);
    const readinessWarning =
      databaseReady === null
        ? readinessError?.code === "42501"
          ? "Database readiness is not authorized for this Admin session."
          : "Database readiness is unavailable or has an unrecognised response."
        : null;

    return {
      ok: true,
      fee: buildPreorderLocalFeeState({
        orderId,
        requests,
        payments,
        fulfilment,
        fulfilmentEvents,
        databaseReady,
        readinessWarning,
      }),
    };
  } catch {
    return failure(
      500,
      "FEE_READ_EXCEPTION",
      "The deferred local delivery fee could not be loaded. Refresh and try again.",
    );
  }
}

/** Request only after the readiness RPC says true and the current state has no blocker. */
export async function requestPreorderLocalFee(
  supabase: SupabaseClient,
  orderId: string,
): Promise<PreorderLocalFeeServiceResult> {
  const before = await readPreorderLocalFee(supabase, orderId);
  if (!before.ok) return before;
  const fee = before.fee;
  if (fee.databaseReady !== true) {
    return failure(409, "FEE_NOT_READY", "The database has not confirmed that every pre-order item is ready.", fee);
  }
  if (fee.activeRequestCount > 0) {
    return failure(409, "FEE_DUPLICATE_REQUEST", "An active local delivery fee request already exists.", fee);
  }
  if (fee.hasVerifiedPayment) {
    return failure(409, "FEE_ALREADY_PAID", "The local delivery fee payment is already verified.", fee);
  }
  if (fee.hasOpenPayment || fee.hasUnknownRequest) {
    return failure(409, "FEE_PAYMENT_IN_PROGRESS", "A payment or unrecognised request is already in progress.", fee);
  }
  if (!fee.canRequest) {
    return failure(
      409,
      "FEE_NOT_READY",
      "Database readiness and the recorded pre-order arrival states could not be reconciled.",
      fee,
    );
  }

  let write: { data: unknown; error: DbError | null };
  try {
    write = await rpcWrite(supabase, PREORDER_LOCAL_FEE_RPC.request, orderId);
  } catch {
    return failure(
      500,
      "FEE_REQUEST_EXCEPTION",
      "The fee request could not be completed. Refresh before retrying.",
      fee,
    );
  }
  if (write.error) {
    if (write.error.code === "23505") {
      return failure(409, "FEE_DUPLICATE_REQUEST", "The database refused a duplicate active request.", fee);
    }
    const failureInfo = databaseFailure(write.error, "FEE_REQUEST_FAILED", "write");
    return failure(failureInfo.status, failureInfo.code, failureInfo.error, fee);
  }
  if (rpcRefused(write.data)) {
    return failure(409, "FEE_REQUEST_REFUSED", "The database refused the fee request. Refresh before retrying.", fee);
  }

  const after = await readPreorderLocalFee(supabase, orderId);
  if (!after.ok) return after;
  if (after.fee.activeRequestCount === 0 && !after.fee.hasVerifiedPayment) {
    return failure(
      409,
      "FEE_REQUEST_UNCONFIRMED",
      "The database did not confirm a new fee request. Refresh before retrying.",
      after.fee,
    );
  }
  return { ok: true, fee: after.fee };
}

/** Cancel only one active, unpaid request with no payment in progress. */
export async function cancelPreorderLocalFee(
  supabase: SupabaseClient,
  orderId: string,
): Promise<PreorderLocalFeeServiceResult> {
  const before = await readPreorderLocalFee(supabase, orderId);
  if (!before.ok) return before;
  const fee = before.fee;
  if (fee.activeRequestCount === 0) {
    return failure(409, "FEE_NOT_ACTIVE", "There is no active local delivery fee request to cancel.", fee);
  }
  if (fee.activeRequestCount > 1 || fee.duplicateActive) {
    return failure(
      409,
      "FEE_DUPLICATE_REQUEST",
      "Multiple active requests exist; resolve them before cancelling.",
      fee,
    );
  }
  if (
    fee.hasVerifiedPayment ||
    fee.hasOpenPayment ||
    fee.hasUnknownRequest ||
    fee.requests.some((request) => request.status === "paid")
  ) {
    return failure(
      409,
      "FEE_CANNOT_CANCEL_PAYMENT",
      "This request is paid or has a payment in progress; it cannot be cancelled here.",
      fee,
    );
  }

  let write: { data: unknown; error: DbError | null };
  try {
    write = await rpcWrite(supabase, PREORDER_LOCAL_FEE_RPC.cancel, orderId);
  } catch {
    return failure(
      500,
      "FEE_CANCEL_EXCEPTION",
      "The fee cancellation could not be completed. Refresh before retrying.",
      fee,
    );
  }
  if (write.error) {
    if (write.error.code === "23505") {
      return failure(
        409,
        "FEE_DUPLICATE_REQUEST",
        "The database refused the cancellation because the request changed.",
        fee,
      );
    }
    const failureInfo = databaseFailure(write.error, "FEE_CANCEL_FAILED", "write");
    return failure(failureInfo.status, failureInfo.code, failureInfo.error, fee);
  }
  if (rpcRefused(write.data)) {
    return failure(409, "FEE_CANCEL_REFUSED", "The database refused the cancellation. Refresh before retrying.", fee);
  }

  const after = await readPreorderLocalFee(supabase, orderId);
  if (!after.ok) return after;
  if (after.fee.hasVerifiedPayment) {
    return failure(
      409,
      "FEE_ALREADY_PAID",
      "A payment was verified while cancellation was being processed.",
      after.fee,
    );
  }
  if (after.fee.activeRequestCount !== 0 || after.fee.feeStatus !== "cancelled") {
    return failure(
      409,
      "FEE_CANCEL_UNCONFIRMED",
      "The database did not confirm the cancellation. Refresh before retrying.",
      after.fee,
    );
  }
  return { ok: true, fee: after.fee };
}
