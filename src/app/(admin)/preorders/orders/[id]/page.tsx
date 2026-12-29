"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, RefreshCw, Save, Truck } from "lucide-react";
import PreorderLocalFeePanel from "@/components/PreorderLocalFeePanel";

/**
 * One pre-order order, in full.
 *
 * The page shows what the server returns and nothing else: the ledger's payment verdict
 * (kept visually apart from the client-reported column), the Admin-only cost and profit
 * snapshots, the legal next statuses per line, the append-only history, and the customer
 * communication log with its real delivery states.
 *
 * Status moves and tracking saves go to the guarded functions; the interface offers only
 * the transitions the database listed as legal, and asks for the confirmation that the
 * database will demand anyway.
 */

type Line = {
  order_item_id: string;
  product_id: string | null;
  product_name: string;
  quantity: number;
  unit_price_ngn: number;
  line_total_ngn: number;
  fulfilment_type: string;
  is_preorder: boolean;
  status: string | null;
  status_label: string;
  supplier_cost_ngn: number | null;
  selling_price_ngn: number | null;
  estimated_profit_ngn: number | null;
  preorder_delivery_min_days: number | null;
  preorder_delivery_max_days: number | null;
  preorder_message: string | null;
  supplier_tracking_number: string | null;
  supplier_tracking_url: string | null;
  speedaf_tracking_number: string | null;
  speedaf_tracking_url: string | null;
  estimated_delivery_date: string | null;
  actual_delivery_date: string | null;
  last_verified_tracking_update: string | null;
  supplier: { name: string; url: string; price: number | null; currency: string } | null;
  allowed_next_statuses: string[];
  needs_confirmation: boolean;
};

type Status = { code: string; label: string; sort_order: number; is_terminal: boolean; needs_confirmation: boolean };

type Event = {
  id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  detail: Record<string, unknown>;
  actor_kind: string;
  created_at: string;
};

type Notification = {
  id: number;
  channel: string;
  template: string;
  recipient_masked: string;
  status: string;
  error_summary: string | null;
  detail: string | null;
  schedule_kind: string | null;
  created_at: string;
};

type DetailResponse = {
  ok: boolean;
  error?: string;
  order: Record<string, unknown>;
  lines: Line[];
  payments: {
    id: string;
    provider: string;
    payment_reference: string;
    amount: number;
    currency_code: string;
    payment_method: string;
    status: string;
    created_at: string;
    verified_at: string | null;
  }[];
  payment_verified: boolean;
  payment_status_client_reported: string | null;
  events: Event[];
  notifications: Notification[];
  statuses: Status[];
};

const EVENT_LABELS: Record<string, string> = {
  payment_confirmed: "Payment confirmed (payment ledger)",
  status_changed: "Status changed",
  tracking_updated: "Tracking updated",
  threshold_reached: "Pre-order sales threshold reached",
};

const NOTIFICATION_STATES: Record<string, { label: string; tone: string }> = {
  sent: { label: "Sent", tone: "green" },
  delivered: { label: "Delivered", tone: "green" },
  queued: { label: "Queued", tone: "amber" },
  failed: { label: "Failed", tone: "red" },
  skipped: { label: "Skipped (rule)", tone: "amber" },
  skipped_quiet: { label: "Held — quiet hours", tone: "amber" },
  skipped_dedup: { label: "Already sent", tone: "amber" },
  skipped_rate: { label: "Held — too soon", tone: "amber" },
  skipped_day_cap: { label: "Held — daily limit", tone: "amber" },
  disabled: { label: "Disabled", tone: "amber" },
};

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `₦${value.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

function when(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

type TrackingDraft = {
  supplier_tracking_number: string;
  supplier_tracking_url: string;
  speedaf_tracking_number: string;
  speedaf_tracking_url: string;
  estimated_delivery_date: string;
  actual_delivery_date: string;
};

function draftFrom(line: Line): TrackingDraft {
  return {
    supplier_tracking_number: line.supplier_tracking_number ?? "",
    supplier_tracking_url: line.supplier_tracking_url ?? "",
    speedaf_tracking_number: line.speedaf_tracking_number ?? "",
    speedaf_tracking_url: line.speedaf_tracking_url ?? "",
    estimated_delivery_date: line.estimated_delivery_date ?? "",
    actual_delivery_date: line.actual_delivery_date ?? "",
  };
}

export default function PreorderOrderDetailPage() {
  const params = useParams<{ id: string }>();
  const orderId = params?.id ?? "";

  const [detail, setDetail] = useState<DetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyLine, setBusyLine] = useState("");
  const [statusDrafts, setStatusDrafts] = useState<Record<string, { status: string; note: string; confirm: boolean }>>(
    {},
  );
  const [trackingDrafts, setTrackingDrafts] = useState<Record<string, TrackingDraft>>({});
  const [openTracking, setOpenTracking] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    if (!orderId) return;
    setLoading(true);
    try {
      const response = await fetch(`/api/preorders/orders/${orderId}`, { headers: { accept: "application/json" } });
      const payload = (await response.json().catch(() => null)) as DetailResponse | null;
      if (!response.ok || !payload?.ok) {
        setError(payload?.error || `Could not load this order (${response.status}).`);
        return;
      }
      setError("");
      setDetail(payload);
      const nextDrafts: Record<string, TrackingDraft> = {};
      const nextStatus: Record<string, { status: string; note: string; confirm: boolean }> = {};
      for (const line of payload.lines) {
        nextDrafts[line.order_item_id] = draftFrom(line);
        nextStatus[line.order_item_id] = {
          status: line.allowed_next_statuses[0] ?? "",
          note: "",
          confirm: false,
        };
      }
      setTrackingDrafts(nextDrafts);
      setStatusDrafts(nextStatus);
    } catch {
      setError("This order could not be loaded. Check the connection and retry.");
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function applyAction(body: Record<string, unknown>, successMessage: string) {
    const response = await fetch("/api/preorders/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => null)) as {
      ok: boolean;
      error?: string;
      notification?: { status: string; reason?: string };
    };
    if (!response.ok || !payload?.ok) throw new Error(payload?.error || "The change could not be saved.");
    const extra =
      payload.notification && payload.notification.status !== "sent" ? ` ${payload.notification.reason ?? ""}` : "";
    setNotice(`${successMessage}${extra}`);
    await load();
  }

  async function changeStatus(line: Line) {
    const draft = statusDrafts[line.order_item_id];
    if (!draft?.status) return;
    const target = detail?.statuses.find((entry) => entry.code === draft.status);
    if (target?.needs_confirmation && !draft.confirm) {
      setError(`“${target.label}” needs an explicit confirmation before it can be applied.`);
      return;
    }
    setBusyLine(line.order_item_id);
    setError("");
    try {
      await applyAction(
        {
          action: "set_status",
          order_item_id: line.order_item_id,
          status: draft.status,
          note: draft.note || undefined,
          confirm: draft.confirm,
        },
        `${line.product_name}: status changed to “${target?.label ?? draft.status}”.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The status could not be changed.");
    } finally {
      setBusyLine("");
    }
  }

  async function saveTracking(line: Line) {
    const draft = trackingDrafts[line.order_item_id];
    if (!draft) return;
    setBusyLine(line.order_item_id);
    setError("");
    try {
      await applyAction(
        { action: "save_tracking", order_item_id: line.order_item_id, ...draft },
        `Tracking saved for ${line.product_name}.`,
      );
      setOpenTracking((current) => ({ ...current, [line.order_item_id]: false }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Tracking could not be saved.");
    } finally {
      setBusyLine("");
    }
  }

  if (loading) return <div className="card">Loading this order…</div>;
  if (error && !detail) {
    return (
      <div className="card">
        <div className="notice error" role="alert">
          <AlertTriangle size={17} /> {error}
        </div>
        <Link className="button ghost" href="/preorders/orders">
          <ArrowLeft size={15} /> Back to Pre-Order Orders
        </Link>
      </div>
    );
  }
  if (!detail) return null;

  const order = detail.order as Record<string, unknown>;
  const statusLabel = (code: string | null) =>
    code ? (detail.statuses.find((entry) => entry.code === code)?.label ?? code) : "Awaiting payment";

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">PRE-ORDER FULFILMENT</div>
          <h1>{String(order.tracking_code ?? "Order")}</h1>
          <p>
            Placed {when(String(order.created_at ?? ""))} · {String(order.customer_name ?? "Customer")} ·{" "}
            {String(order.delivery_city ?? "")} {String(order.delivery_state ?? "")}
          </p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
          <Link className="button ghost" href="/preorders/orders">
            <ArrowLeft size={15} /> All pre-orders
          </Link>
        </div>
      </div>

      {notice && (
        <div className="notice success" role="status" style={{ marginBottom: 14 }}>
          <Check size={17} /> {notice}
        </div>
      )}
      {error && (
        <div className="notice error" role="alert" style={{ marginBottom: 14 }}>
          <AlertTriangle size={17} /> {error}
        </div>
      )}

      <PreorderLocalFeePanel orderId={orderId} onOrderChanged={load} />

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
          gap: 14,
          marginBottom: 16,
        }}
      >
        <section className="card">
          <div className="section-title">
            <h2>Payment</h2>
            <span className={detail.payment_verified ? "status-badge green" : "status-badge amber"}>
              {detail.payment_verified ? "Verified in ledger" : "Not verified"}
            </span>
          </div>
          {detail.payments.length === 0 ? (
            <p className="helper">
              No verified payment exists for this order. The client-reported column reads “
              {detail.payment_status_client_reported ?? "unknown"}”, which is what the browser said — not evidence of
              payment.
            </p>
          ) : (
            <div className="stack">
              {detail.payments.map((payment) => (
                <div key={payment.id} className="stat-line">
                  <span>
                    <b>
                      {money(payment.amount)} {payment.currency_code}
                    </b>
                    <br />
                    {payment.provider} · {payment.payment_method}
                    <br />
                    <span className="tag">reference {payment.payment_reference}</span>
                  </span>
                  <span className={payment.status === "verified" ? "status-badge green" : "status-badge"}>
                    {payment.status} {when(payment.verified_at)}
                  </span>
                </div>
              ))}
              <span className="field-note">
                Client-reported status for reference only: “{detail.payment_status_client_reported ?? "unknown"}”.
              </span>
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-title">
            <h2>Totals</h2>
            <span className="status-badge amber">Admin-only</span>
          </div>
          <div className="stack">
            <div className="stat-line">
              <span>Order total (as placed)</span>
              <b>{money(Number(order.total_amount_ngn ?? 0))}</b>
            </div>
            <div className="stat-line">
              <span>Pre-order supplier cost (snapshots)</span>
              <b>{money(detail.lines.reduce((sum, line) => sum + (line.supplier_cost_ngn ?? 0), 0))}</b>
            </div>
            <div className="stat-line">
              <span>Estimated gross profit (snapshots)</span>
              <b>{money(detail.lines.reduce((sum, line) => sum + (line.estimated_profit_ngn ?? 0), 0))}</b>
            </div>
            <span className="field-note">
              Estimated figures exclude every other business expense and are never treated as confirmed net profit.
            </span>
          </div>
        </section>

        <section className="card">
          <div className="section-title">
            <h2>Customer</h2>
            <span className="tag">visible to administrators</span>
          </div>
          <div className="stack">
            <div className="stat-line">
              <span>Name</span>
              <b>{String(order.customer_name ?? "—")}</b>
            </div>
            <div className="stat-line">
              <span>Email</span>
              <b>{String(order.customer_email ?? "—")}</b>
            </div>
            <div className="stat-line">
              <span>Phone</span>
              <b>{String(order.customer_phone ?? "—")}</b>
            </div>
            <div className="stat-line">
              <span>Address</span>
              <b>
                {String(order.delivery_address ?? "—")}, {String(order.delivery_city ?? "")}
              </b>
            </div>
          </div>
        </section>
      </div>

      <section className="card" style={{ marginBottom: 16 }}>
        <div className="section-title">
          <h2>Order lines</h2>
          <span className="tag">each line keeps its own fulfilment state</span>
        </div>
        {detail.lines.map((line) => {
          const draft = trackingDrafts[line.order_item_id];
          const statusDraft = statusDrafts[line.order_item_id];
          const target = detail.statuses.find((entry) => entry.code === statusDraft?.status);
          return (
            <div
              key={line.order_item_id}
              style={{
                border: "1px solid var(--border, #e5e5e5)",
                borderRadius: 10,
                padding: 14,
                marginBottom: 12,
              }}
            >
              <div className="section-title">
                <h3 style={{ margin: 0 }}>
                  {line.product_name}{" "}
                  <span className="tag">
                    × {line.quantity} · {line.fulfilment_type === "pre_order" ? "Pre-order" : "In stock"}
                  </span>
                </h3>
                <span className="status-badge">{line.status_label}</span>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <div className="stat-line">
                  <span>Selling price</span>
                  <b>{money(line.selling_price_ngn)}</b>
                </div>
                <div className="stat-line">
                  <span>Supplier cost</span>
                  <b>{money(line.supplier_cost_ngn)}</b>
                </div>
                <div className="stat-line">
                  <span>Est. gross profit</span>
                  <b>{money(line.estimated_profit_ngn)}</b>
                </div>
                <div className="stat-line">
                  <span>Delivery window</span>
                  <b>
                    {line.preorder_delivery_min_days != null && line.preorder_delivery_max_days != null
                      ? `${line.preorder_delivery_min_days}–${line.preorder_delivery_max_days} days`
                      : "—"}
                  </b>
                </div>
                <div className="stat-line">
                  <span>Est. delivery</span>
                  <b>{line.estimated_delivery_date ?? "—"}</b>
                </div>
                <div className="stat-line">
                  <span>Actual delivery</span>
                  <b>{line.actual_delivery_date ?? "—"}</b>
                </div>
              </div>

              {line.supplier && (
                <p className="field-note" style={{ marginBottom: 10 }}>
                  Supplier: {line.supplier.name || "not recorded"}
                  {line.supplier.url ? (
                    <>
                      {" · "}
                      <a href={line.supplier.url} target="_blank" rel="noreferrer">
                        source listing
                      </a>
                    </>
                  ) : null}
                  {line.supplier.price != null
                    ? ` · reference ${money(line.supplier.price)} ${line.supplier.currency}`
                    : ""}
                </p>
              )}

              {line.is_preorder ? (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
                  <div className="stack">
                    <div className="section-title">
                      <h3 style={{ margin: 0, fontSize: 14 }}>Change status</h3>
                    </div>
                    <div className="field">
                      <label>New status</label>
                      <select
                        className="input"
                        value={statusDraft?.status ?? ""}
                        onChange={(event) =>
                          setStatusDrafts((current) => ({
                            ...current,
                            [line.order_item_id]: {
                              ...current[line.order_item_id],
                              status: event.target.value,
                              confirm: false,
                            },
                          }))
                        }
                      >
                        <option value="">Choose a status…</option>
                        {line.allowed_next_statuses.map((code) => (
                          <option key={code} value={code}>
                            {statusLabel(code)}
                          </option>
                        ))}
                      </select>
                      {line.allowed_next_statuses.length === 0 && (
                        <span className="field-note">
                          This line is in a terminal state; no further moves are legal.
                        </span>
                      )}
                    </div>
                    <div className="field">
                      <label>Note (optional)</label>
                      <input
                        className="input"
                        value={statusDraft?.note ?? ""}
                        onChange={(event) =>
                          setStatusDrafts((current) => ({
                            ...current,
                            [line.order_item_id]: { ...current[line.order_item_id], note: event.target.value },
                          }))
                        }
                        placeholder="Why is this changing?"
                      />
                    </div>
                    {target?.needs_confirmation && (
                      <label className="checkbox" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <input
                          type="checkbox"
                          checked={statusDraft?.confirm ?? false}
                          onChange={(event) =>
                            setStatusDrafts((current) => ({
                              ...current,
                              [line.order_item_id]: { ...current[line.order_item_id], confirm: event.target.checked },
                            }))
                          }
                          style={{ width: 18, height: 18 }}
                        />
                        I confirm this order is really “{target.label}”.
                      </label>
                    )}
                    <button
                      type="button"
                      className="button"
                      disabled={busyLine === line.order_item_id || !statusDraft?.status}
                      onClick={() => void changeStatus(line)}
                    >
                      {busyLine === line.order_item_id ? "Saving…" : "Apply status"}
                    </button>
                  </div>

                  <div className="stack">
                    <div className="section-title">
                      <h3 style={{ margin: 0, fontSize: 14 }}>Tracking</h3>
                      <button
                        type="button"
                        className="button small ghost"
                        onClick={() =>
                          setOpenTracking((current) => ({
                            ...current,
                            [line.order_item_id]: !current[line.order_item_id],
                          }))
                        }
                      >
                        {openTracking[line.order_item_id] ? "Hide" : "Enter tracking"}
                      </button>
                    </div>
                    <p className="field-note">
                      {line.supplier_tracking_number || line.speedaf_tracking_number ? (
                        <>
                          Saved: {line.supplier_tracking_number && <>supplier {line.supplier_tracking_number}</>}
                          {line.supplier_tracking_number && line.speedaf_tracking_number && " · "}
                          {line.speedaf_tracking_number && <>Speedaf {line.speedaf_tracking_number}</>}
                          {line.last_verified_tracking_update && (
                            <> · last checked {when(line.last_verified_tracking_update)}</>
                          )}
                        </>
                      ) : (
                        "No tracking recorded yet. Only enter numbers you have actually been given."
                      )}
                    </p>
                    {openTracking[line.order_item_id] && draft && (
                      <>
                        <div className="form-grid">
                          <div className="field">
                            <label>Supplier tracking number</label>
                            <input
                              className="input"
                              value={draft.supplier_tracking_number}
                              maxLength={100}
                              onChange={(event) =>
                                setTrackingDrafts((current) => ({
                                  ...current,
                                  [line.order_item_id]: {
                                    ...current[line.order_item_id],
                                    supplier_tracking_number: event.target.value,
                                  },
                                }))
                              }
                              placeholder="e.g. SF123456789"
                            />
                          </div>
                          <div className="field">
                            <label>Supplier tracking URL</label>
                            <input
                              className="input"
                              type="url"
                              value={draft.supplier_tracking_url}
                              maxLength={500}
                              onChange={(event) =>
                                setTrackingDrafts((current) => ({
                                  ...current,
                                  [line.order_item_id]: {
                                    ...current[line.order_item_id],
                                    supplier_tracking_url: event.target.value,
                                  },
                                }))
                              }
                              placeholder="https://…"
                            />
                          </div>
                          <div className="field">
                            <label>Speedaf tracking number</label>
                            <input
                              className="input"
                              value={draft.speedaf_tracking_number}
                              maxLength={100}
                              onChange={(event) =>
                                setTrackingDrafts((current) => ({
                                  ...current,
                                  [line.order_item_id]: {
                                    ...current[line.order_item_id],
                                    speedaf_tracking_number: event.target.value,
                                  },
                                }))
                              }
                              placeholder="e.g. SA987654321"
                            />
                          </div>
                          <div className="field">
                            <label>Speedaf tracking URL</label>
                            <input
                              className="input"
                              type="url"
                              value={draft.speedaf_tracking_url}
                              maxLength={500}
                              onChange={(event) =>
                                setTrackingDrafts((current) => ({
                                  ...current,
                                  [line.order_item_id]: {
                                    ...current[line.order_item_id],
                                    speedaf_tracking_url: event.target.value,
                                  },
                                }))
                              }
                              placeholder="https://…"
                            />
                          </div>
                          <div className="field">
                            <label>Estimated delivery date</label>
                            <input
                              className="input"
                              type="date"
                              value={draft.estimated_delivery_date}
                              onChange={(event) =>
                                setTrackingDrafts((current) => ({
                                  ...current,
                                  [line.order_item_id]: {
                                    ...current[line.order_item_id],
                                    estimated_delivery_date: event.target.value,
                                  },
                                }))
                              }
                            />
                          </div>
                          <div className="field">
                            <label>Actual delivery date</label>
                            <input
                              className="input"
                              type="date"
                              value={draft.actual_delivery_date}
                              max={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
                              onChange={(event) =>
                                setTrackingDrafts((current) => ({
                                  ...current,
                                  [line.order_item_id]: {
                                    ...current[line.order_item_id],
                                    actual_delivery_date: event.target.value,
                                  },
                                }))
                              }
                            />
                          </div>
                        </div>
                        <div className="actions">
                          <button
                            type="button"
                            className="button primary"
                            disabled={busyLine === line.order_item_id}
                            onClick={() => void saveTracking(line)}
                          >
                            <Save size={15} /> {busyLine === line.order_item_id ? "Saving…" : "Save tracking"}
                          </button>
                        </div>
                        <p className="field-note">
                          Saving records the change in this order’s history. A customer notification is sent by the
                          pre-order notification service — this page never claims one was delivered.
                        </p>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <p className="field-note">
                  In-stock line: its progress is the order’s own dispatch state, not the pre-order workflow.
                </p>
              )}
            </div>
          );
        })}
      </section>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 14 }}>
        <section className="card">
          <div className="section-title">
            <h2>Status history</h2>
            <span className="tag">append-only</span>
          </div>
          {detail.events.length === 0 ? (
            <p className="helper">No events recorded yet.</p>
          ) : (
            <div className="stack">
              {detail.events.map((event) => (
                <div key={event.id} className="stat-line">
                  <span>
                    <b>{EVENT_LABELS[event.event_type] ?? event.event_type}</b>
                    <br />
                    {event.from_status && event.to_status && event.from_status !== event.to_status ? (
                      <>
                        {statusLabel(event.from_status)} → {statusLabel(event.to_status)}
                        <br />
                      </>
                    ) : event.to_status ? (
                      <>
                        {statusLabel(event.to_status)}
                        <br />
                      </>
                    ) : null}
                    <span className="tag">
                      {when(event.created_at)} · by {event.actor_kind}
                    </span>
                    {typeof event.detail?.note === "string" && event.detail.note ? (
                      <div className="field-note">“{event.detail.note}”</div>
                    ) : null}
                    {event.event_type === "tracking_updated" &&
                    event.detail &&
                    typeof event.detail.fields === "object" ? (
                      <div className="field-note">
                        {Object.keys(event.detail.fields as Record<string, unknown>).join(", ")} updated
                      </div>
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-title">
            <h2>Customer communication</h2>
            <span className="tag">from the notification log</span>
          </div>
          {detail.notifications.length === 0 ? (
            <p className="helper">No customer notification has been attempted for this order.</p>
          ) : (
            <div className="stack">
              {detail.notifications.map((entry) => {
                const state = NOTIFICATION_STATES[entry.status] ?? { label: entry.status, tone: "" };
                return (
                  <div key={entry.id} className="stat-line">
                    <span>
                      <b>{entry.template}</b>
                      <br />
                      <span className="tag">
                        {entry.channel} → {entry.recipient_masked} · {when(entry.created_at)}
                      </span>
                      {entry.error_summary && <div className="field-note">{entry.error_summary}</div>}
                      {entry.detail && <div className="field-note">{entry.detail}</div>}
                    </span>
                    <span className={state.tone ? `status-badge ${state.tone}` : "status-badge"}>{state.label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <div className="actions" style={{ marginTop: 16 }}>
        <Truck size={15} />
        <span className="field-note">
          Status moves are validated by the database: an illegal transition is refused with the list of legal ones, and
          cancel / refund / delivered require an explicit confirmation the server checks too.
        </span>
      </div>
    </>
  );
}
