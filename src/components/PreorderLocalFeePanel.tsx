"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, RefreshCw, Truck } from "lucide-react";
import type { PreorderLocalFeeState } from "@/lib/preorder-local-fee";

type FeeResponse = {
  ok: boolean;
  fee?: PreorderLocalFeeState;
  error?: string;
  code?: string;
};

type Props = {
  orderId: string;
  /** Called after a real payment-state change, or an explicit order refresh. */
  onOrderChanged?: () => void | Promise<void>;
  /** General orders can be in-stock; do not show an optional fee setup error there. */
  hideOnUnavailable?: boolean;
};

const STATUS_TONES: Record<string, string> = {
  pending: "amber",
  requested: "blue",
  paid: "green",
  cancelled: "gray",
};

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "Amount unavailable";
  return `₦${value.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

function when(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

function label(value: string): string {
  return value.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

function paymentKey(fee: PreorderLocalFeeState): string {
  return JSON.stringify({
    feeStatus: fee.feeStatus,
    payments: fee.payments.map((payment) => [
      payment.id,
      payment.status,
      payment.verified,
      payment.paymentReference,
      payment.verifiedAt,
    ]),
  });
}

/**
 * A deliberately separate fee view. It never receives the supplier-rich order
 * detail object; all data comes from the narrow Admin fee endpoint.
 */
export default function PreorderLocalFeePanel({ orderId, onOrderChanged, hideOnUnavailable = false }: Props) {
  const [fee, setFee] = useState<PreorderLocalFeeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [missingPrerequisites, setMissingPrerequisites] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<"request" | "cancel" | null>(null);
  const [requestConfirm, setRequestConfirm] = useState(false);
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const previousPaymentKey = useRef<string | null>(null);
  const onOrderChangedRef = useRef(onOrderChanged);

  useEffect(() => {
    onOrderChangedRef.current = onOrderChanged;
  }, [onOrderChanged]);

  const load = useCallback(
    async (options: { quiet?: boolean; refreshOrder?: boolean } = {}) => {
      if (!orderId) return;
      setMissingPrerequisites(false);
      if (options.quiet) setRefreshing(true);
      else setLoading(true);
      try {
        const response = await fetch(`/api/preorders/orders/${orderId}/local-fee`, {
          cache: "no-store",
          headers: { accept: "application/json" },
        });
        const payload = (await response.json().catch(() => null)) as FeeResponse | null;
        setMissingPrerequisites(payload?.code === "FEE_PREREQUISITES_MISSING");
        if (payload?.fee) setFee(payload.fee);
        if (!response.ok || !payload?.ok || !payload.fee) {
          setError(payload?.error || `Could not load the local delivery fee (${response.status}).`);
          return;
        }

        const nextKey = paymentKey(payload.fee);
        const previousKey = previousPaymentKey.current;
        previousPaymentKey.current = nextKey;
        setError("");
        const paymentChanged = previousKey !== null && previousKey !== nextKey;
        if (options.refreshOrder || paymentChanged) {
          await onOrderChangedRef.current?.();
        }
      } catch {
        setMissingPrerequisites(false);
        setError("The local delivery fee could not be loaded. Check the connection and retry.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [orderId],
  );

  useEffect(() => {
    previousPaymentKey.current = null;
    setFee(null);
    setError("");
    setMissingPrerequisites(false);
    setNotice("");
    void load();
  }, [load]);

  const shouldPoll = fee?.feeStatus === "requested" || fee?.hasOpenPayment === true;
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => void load({ quiet: true }), 15_000);
    return () => window.clearInterval(timer);
  }, [load, shouldPoll]);

  async function perform(action: "request" | "cancel") {
    if (!fee || busy) return;
    if (action === "request" && (!fee.canRequest || !requestConfirm)) {
      setError("Confirm database readiness and every pre-order item’s arrival before requesting payment.");
      return;
    }
    if (action === "cancel" && (!fee.canCancel || !cancelConfirm)) {
      setError("Confirm that this single request is unpaid and has no payment in progress.");
      return;
    }

    setBusy(action);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/preorders/orders/${orderId}/local-fee`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ action, confirmed: true }),
      });
      const payload = (await response.json().catch(() => null)) as FeeResponse | null;
      if (!response.ok || !payload?.ok) {
        if (payload?.fee) setFee(payload.fee);
        throw new Error(payload?.error || "The database did not confirm the fee change.");
      }
      if (payload.fee) setFee(payload.fee);
      setNotice(action === "request" ? "Local delivery payment request created." : "Unpaid request cancelled.");
      setRequestConfirm(false);
      setCancelConfirm(false);
      // Re-read both surfaces. This also refreshes the parent after a webhook-driven
      // payment-status change instead of leaving stale order details on screen.
      await load({ quiet: true, refreshOrder: true });
    } catch (caught) {
      await load({ quiet: true });
      setError(caught instanceof Error ? caught.message : "The fee change could not be completed.");
    } finally {
      setBusy(null);
    }
  }

  if (loading && !fee) {
    return <div className="card">Loading deferred local delivery fee…</div>;
  }
  if (hideOnUnavailable && missingPrerequisites && !fee) return null;
  if (error && !fee) {
    return (
      <section className="card" style={{ marginBottom: 16 }}>
        <div className="notice error" role="alert">
          <AlertTriangle size={17} /> {error}
        </div>
        <p className="helper">
          The proposed deferred-fee tables and functions must be deployed with Admin read/execute access before this
          panel can load.
        </p>
        <button type="button" className="button small ghost" onClick={() => void load()}>
          <RefreshCw size={14} /> Try again
        </button>
      </section>
    );
  }
  if (!fee) return null;
  if (!fee.isPreorder && fee.requests.length === 0 && fee.payments.length === 0) return null;

  const statusTone = STATUS_TONES[fee.feeStatus] ?? "gray";
  const readinessLabel =
    fee.databaseReady === true ? "Confirmed" : fee.databaseReady === false ? "Not confirmed" : "Unknown";

  return (
    <section className="card" style={{ marginBottom: 16 }} aria-labelledby="local-fee-heading">
      <div className="section-title">
        <h2 id="local-fee-heading">
          <Truck size={18} /> Deferred local delivery fee
        </h2>
        <span className={`status-badge ${statusTone}`}>{label(fee.feeStatus)}</span>
      </div>

      {notice && (
        <div className="notice success" role="status" style={{ marginBottom: 12 }}>
          <Check size={16} /> {notice}
        </div>
      )}
      {error && (
        <div className="notice error" role="alert" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} /> {error}
        </div>
      )}
      {fee.warning && (
        <div className="notice warn" role="status" style={{ marginBottom: 12 }}>
          <AlertTriangle size={16} /> {fee.warning}
        </div>
      )}

      <div className="stack">
        <div className="stat-line">
          <span>Deferred fee amount</span>
          <b>{money(fee.amountNgN)}</b>
        </div>
        <div className="stat-line">
          <span>Every pre-order item has arrived in Nigeria</span>
          <b>{fee.everyPreorderItemArrived ? "Yes" : fee.hasPreorderItems ? "No" : "Unknown"}</b>
        </div>
        <div className="stat-line">
          <span>Database payment-request readiness</span>
          <b>{readinessLabel}</b>
        </div>
        <span className="field-note">
          Later fulfilment states count as arrived. A request is enabled only when the database independently confirms
          readiness; the order&apos;s client-reported payment field is not used.
        </span>
      </div>

      <div className="actions" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="button small ghost"
          disabled={refreshing || busy !== null}
          onClick={() => void load({ refreshOrder: true })}
        >
          <RefreshCw size={14} /> {refreshing ? "Refreshing…" : "Refresh order & payment status"}
        </button>
      </div>

      {fee.activeRequest && (
        <div className="notice warn" style={{ marginTop: 12 }}>
          <AlertTriangle size={16} />
          <div>
            <b>Active request: {label(fee.activeRequest.status)}</b>
            <div className="field-note">
              {fee.activeRequestCount} active request{fee.activeRequestCount === 1 ? "" : "s"}. Duplicate active
              requests are blocked.
            </div>
          </div>
        </div>
      )}

      {fee.canRequest && (
        <div style={{ borderTop: "1px solid var(--border, #e5e5e5)", marginTop: 14, paddingTop: 14 }}>
          <label className="checkbox" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <input
              type="checkbox"
              checked={requestConfirm}
              onChange={(event) => setRequestConfirm(event.target.checked)}
              style={{ width: 18, height: 18, marginTop: 2 }}
            />
            <span>
              I confirm that every pre-order item has arrived in Nigeria and I want to request the separate local
              delivery payment.
            </span>
          </label>
          <button
            type="button"
            className="button primary small"
            style={{ marginTop: 10 }}
            disabled={!requestConfirm || busy !== null}
            onClick={() => void perform("request")}
          >
            {busy === "request" ? "Requesting…" : "Request local delivery payment"}
          </button>
        </div>
      )}

      {fee.activeRequest && (
        <div style={{ borderTop: "1px solid var(--border, #e5e5e5)", marginTop: 14, paddingTop: 14 }}>
          {fee.canCancel ? (
            <>
              <label className="checkbox" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                <input
                  type="checkbox"
                  checked={cancelConfirm}
                  onChange={(event) => setCancelConfirm(event.target.checked)}
                  style={{ width: 18, height: 18, marginTop: 2 }}
                />
                <span>I confirm that this single request is unpaid and has no payment in progress; cancel it.</span>
              </label>
              <button
                type="button"
                className="button small"
                style={{ marginTop: 10 }}
                disabled={!cancelConfirm || busy !== null}
                onClick={() => void perform("cancel")}
              >
                {busy === "cancel" ? "Cancelling…" : "Cancel unpaid request"}
              </button>
            </>
          ) : (
            <p className="field-note">
              Cancellation is disabled while a payment is verified, a payment is in progress, or the request state is
              unclear.
            </p>
          )}
        </div>
      )}

      {!fee.canRequest && !fee.activeRequest && !fee.hasVerifiedPayment && !fee.hasOpenPayment && (
        <p className="field-note" style={{ marginTop: 12 }}>
          {fee.databaseReady !== true
            ? "The database has not confirmed readiness, so no payment request can be created."
            : "No new request is available in the current fee state."}
        </p>
      )}

      <div className="subtle-divider" style={{ margin: "14px 0" }} />
      <h3 style={{ fontSize: 15, marginBottom: 8 }}>Fee requests</h3>
      {fee.requests.length === 0 ? (
        <p className="helper">No local delivery fee request has been recorded.</p>
      ) : (
        <div className="stack">
          {fee.requests.map((request) => (
            <div key={request.id} className="stat-line">
              <span>
                <b>{label(request.status)}</b> · {money(request.amountNgN)}
                <br />
                <span className="tag">requested {when(request.requestedAt)}</span>
                {request.createdAt && <span className="tag"> created {when(request.createdAt)}</span>}
                {request.updatedAt && <span className="tag"> updated {when(request.updatedAt)}</span>}
                {request.cancelledAt && <span className="tag"> cancelled {when(request.cancelledAt)}</span>}
              </span>
            </div>
          ))}
        </div>
      )}

      <h3 style={{ fontSize: 15, margin: "14px 0 8px" }}>Payments</h3>
      {fee.payments.length === 0 ? (
        <p className="helper">No local delivery fee payment has been recorded.</p>
      ) : (
        <div className="stack">
          {fee.payments.map((payment) => (
            <div key={payment.id} className="stat-line">
              <span>
                <b>{payment.provider === "paystack" ? "Paystack" : label(payment.provider)}</b> ·{" "}
                {money(payment.amountNgN)} {payment.currencyCode}
                <br />
                {payment.provider === "paystack" ? (
                  <span className="tag">reference {payment.paymentReference ?? "not recorded"}</span>
                ) : (
                  <span className="tag">No Paystack reference</span>
                )}
                <br />
                <span className={payment.verified ? "status-badge green" : "status-badge amber"}>
                  {payment.verified ? "Verified payment" : `Not verified · ${label(payment.status)}`}
                </span>
                <br />
                <span className="tag">created {when(payment.createdAt)}</span>
                {payment.verifiedAt && <span className="tag"> verified {when(payment.verifiedAt)}</span>}
              </span>
            </div>
          ))}
        </div>
      )}
      <p className="field-note">Verified status and Paystack references come from the fee payment ledger.</p>

      <h3 style={{ fontSize: 15, margin: "14px 0 8px" }}>Relevant fulfilment events</h3>
      {fee.fulfilmentEvents.length === 0 ? (
        <p className="helper">No fulfilment events have been recorded.</p>
      ) : (
        <div className="stack">
          {fee.fulfilmentEvents.map((event) => (
            <div key={event.id} className="stat-line">
              <span>
                <b>{label(event.eventType)}</b>
                <br />
                {event.fromStatus && event.toStatus ? (
                  <span>
                    {label(event.fromStatus)} → {label(event.toStatus)}
                  </span>
                ) : event.toStatus ? (
                  <span>{label(event.toStatus)}</span>
                ) : null}
                <br />
                <span className="tag">
                  {when(event.createdAt)}
                  {event.actorKind ? ` · by ${event.actorKind}` : ""}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
