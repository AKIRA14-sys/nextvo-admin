/**
 * Shared, client-safe rules for the deferred local delivery fee panel.
 *
 * This module deliberately has no Supabase or Next.js imports. The database remains
 * authoritative for readiness and for every write. These functions only turn the
 * narrow, server-projected rows into something an Admin can understand.
 */

export const PREORDER_LOCAL_FEE_STATUSES = ["pending", "requested", "paid", "cancelled"] as const;
export type PreorderLocalFeeStatus = (typeof PREORDER_LOCAL_FEE_STATUSES)[number];

export type PreorderLocalFeeRequest = {
  id: string;
  orderId: string;
  amountNgN: number | null;
  status: string;
  active: boolean;
  requestedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  cancelledAt: string | null;
};

export type PreorderLocalFeePayment = {
  id: string;
  requestId: string | null;
  orderId: string;
  provider: string;
  /** Only a Paystack reference is returned by the server projection. */
  paymentReference: string | null;
  amountNgN: number | null;
  currencyCode: string;
  status: string;
  verified: boolean;
  createdAt: string | null;
  verifiedAt: string | null;
};

export type PreorderLocalFeeFulfilmentEvent = {
  id: string;
  orderItemId: string | null;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  actorKind: string | null;
  createdAt: string | null;
};

export type PreorderLocalFeeState = {
  orderId: string;
  isPreorder: boolean;
  /** The result of nextvo_preorder_order_ready_for_local_fee, not a UI calculation. */
  databaseReady: boolean | null;
  readinessKnown: boolean;
  hasPreorderItems: boolean;
  everyPreorderItemArrived: boolean;
  feeStatus: PreorderLocalFeeStatus;
  amountNgN: number | null;
  requests: PreorderLocalFeeRequest[];
  payments: PreorderLocalFeePayment[];
  fulfilmentEvents: PreorderLocalFeeFulfilmentEvent[];
  activeRequest: PreorderLocalFeeRequest | null;
  activeRequestCount: number;
  duplicateActive: boolean;
  hasVerifiedPayment: boolean;
  hasOpenPayment: boolean;
  hasUnknownRequest: boolean;
  canRequest: boolean;
  canCancel: boolean;
  confirmationRequired: true;
  warning: string | null;
};

/** Later states are after Arrived in Nigeria in the existing transition matrix. */
const ARRIVED_IN_NIGERIA_STATUSES = new Set(["arrived_in_nigeria", "with_speedaf", "out_for_delivery", "delivered"]);

const ACTIVE_REQUEST_STATUSES = new Set(["pending", "requested", "open", "active", "paid"]);
const OPEN_PAYMENT_STATUSES = new Set([
  "pending",
  "processing",
  "initiated",
  "awaiting_payment",
  "paid",
  "success",
  "successful",
  "unverified",
  "unknown",
]);

function statusText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .toLowerCase()
    .replace(/^canceled$/, "cancelled");
}

export function isPreorderLocalFeeArrivalStatus(status: unknown): boolean {
  return typeof status === "string" && ARRIVED_IN_NIGERIA_STATUSES.has(status);
}

/**
 * Mixed orders wait only for their pre-order lines. No pre-order lines is not
 * readiness, and an in-stock line never makes the answer true by itself.
 */
export function everyPreorderItemHasArrived(rows: readonly { fulfilment_type?: unknown; status?: unknown }[]): boolean {
  const preorderRows = rows.filter((row) => row.fulfilment_type === "pre_order");
  return preorderRows.length > 0 && preorderRows.every((row) => isPreorderLocalFeeArrivalStatus(row.status));
}

export function isActivePreorderLocalFeeRequest(status: unknown): boolean {
  return ACTIVE_REQUEST_STATUSES.has(statusText(status));
}

export function isOpenPreorderLocalFeePayment(status: unknown): boolean {
  return OPEN_PAYMENT_STATUSES.has(statusText(status));
}

/**
 * Only the trusted fee-payment ledger's `verified` status counts. A paid_at
 * timestamp, a request marked paid, or a browser-supplied order status does not.
 */
export function isVerifiedPreorderLocalFeePayment(status: unknown): boolean {
  return statusText(status) === "verified";
}

function isCancelledRequest(status: unknown): boolean {
  return statusText(status) === "cancelled";
}

function isFailedOrClosedPayment(status: unknown): boolean {
  return ["failed", "cancelled", "canceled", "refunded"].includes(statusText(status));
}

/**
 * Paid is based on a verified payment, never on a request's self-declared paid
 * status. An unverified paid/success payment remains requested and blocks writes.
 */
export function derivePreorderLocalFeeStatus(
  requests: readonly Pick<PreorderLocalFeeRequest, "status">[],
  payments: readonly Pick<PreorderLocalFeePayment, "status" | "verified">[],
): PreorderLocalFeeStatus {
  if (payments.some((payment) => payment.verified)) return "paid";
  if (requests.some((request) => isActivePreorderLocalFeeRequest(request.status))) return "requested";
  // A non-cancelled request with an unrecognised status is shown as requested and
  // blocks a new request; it is never silently treated as no request.
  if (requests.some((request) => !isCancelledRequest(request.status))) return "requested";
  if (payments.some((payment) => !isFailedOrClosedPayment(payment.status))) return "requested";
  if (requests.some((request) => isCancelledRequest(request.status))) return "cancelled";
  return "pending";
}

export function buildPreorderLocalFeeState(input: {
  orderId: string;
  requests: readonly PreorderLocalFeeRequest[];
  payments: readonly PreorderLocalFeePayment[];
  fulfilment: readonly { fulfilment_type?: unknown; status?: unknown }[];
  fulfilmentEvents: readonly PreorderLocalFeeFulfilmentEvent[];
  databaseReady: boolean | null;
  readinessWarning?: string | null;
}): PreorderLocalFeeState {
  const requests = input.requests.map((request) => ({
    ...request,
    active: isActivePreorderLocalFeeRequest(request.status),
  }));
  const activeRequests = requests.filter((request) => request.active);
  const hasVerifiedPayment = input.payments.some((payment) => payment.verified);
  const hasOpenPayment = input.payments.some((payment) => isOpenPreorderLocalFeePayment(payment.status));
  const hasUnknownRequest = requests.some((request) => request.status === "unknown");
  const feeStatus = derivePreorderLocalFeeStatus(requests, input.payments);
  const everyArrived = everyPreorderItemHasArrived(input.fulfilment);
  const hasPreorderRows = input.fulfilment.some((row) => row.fulfilment_type === "pre_order");
  const arrivalMismatch = input.databaseReady === true && hasPreorderRows && !everyArrived;
  const isPreorder =
    hasPreorderRows || input.databaseReady === true || requests.length > 0 || input.payments.length > 0;
  const duplicateActive = activeRequests.length > 1;

  let warning: string | null = input.readinessWarning ?? null;
  if (duplicateActive) {
    warning = "Multiple active fee requests exist. Do not create another; resolve the duplicates in the database.";
  } else if (hasUnknownRequest) {
    warning = "A fee request has an unrecognised database status. New requests and cancellation are disabled.";
  } else if (arrivalMismatch) {
    warning = "Database readiness and the recorded pre-order arrival states disagree. The request is disabled.";
  } else if (input.databaseReady === null && !warning) {
    warning = "Database readiness could not be confirmed. The payment request is disabled.";
  }

  const canRequest =
    input.databaseReady === true &&
    activeRequests.length === 0 &&
    !hasVerifiedPayment &&
    !hasOpenPayment &&
    !hasUnknownRequest &&
    !arrivalMismatch;

  // A paid/unverified request or an open payment is not safe to cancel. The RPC
  // remains the final authority and must enforce the same rule atomically.
  const canCancel =
    activeRequests.length === 1 &&
    !hasVerifiedPayment &&
    !hasOpenPayment &&
    !hasUnknownRequest &&
    !requests.some((request) => request.status === "paid");

  return {
    orderId: input.orderId,
    isPreorder,
    databaseReady: input.databaseReady,
    readinessKnown: input.databaseReady !== null,
    hasPreorderItems: hasPreorderRows,
    everyPreorderItemArrived: everyArrived,
    feeStatus,
    // The server orders newest first. Never turn an unknown amount into zero.
    amountNgN: requests[0]?.amountNgN ?? input.payments[0]?.amountNgN ?? null,
    requests,
    payments: [...input.payments],
    fulfilmentEvents: [...input.fulfilmentEvents],
    activeRequest: activeRequests[0] ?? null,
    activeRequestCount: activeRequests.length,
    duplicateActive,
    hasVerifiedPayment,
    hasOpenPayment,
    hasUnknownRequest,
    canRequest,
    canCancel,
    confirmationRequired: true,
    warning,
  };
}
