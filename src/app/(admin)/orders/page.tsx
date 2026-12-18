"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BellRing, ClipboardList, MessageCircle, RefreshCw, Search } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError, titleCase } from "@/lib/format";
import { describeFollowUp, followUpState, normalizeNote, parseLocalDateTime, toLocalInputValue } from "@/lib/crm";
import { maskPhone, normalizePhone } from "@/lib/phone";
import { paymentBadge } from "@/lib/orders-dispatch";
import { templateForStatus, WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS } from "@/lib/server/whatsapp";
import type { OrderRow } from "@/types/database";

// Shared row shape from src/types/database.ts; this page previously declared its own
// copy and had already drifted from the dashboard and payments views.
type Order = OrderRow;

const statuses = ["awaiting_payment", "confirmed", "processing", "shipped", "delivered", "cancelled"];

// The delivery workflow is a separate, append-only timeline (nextvo_delivery_events) —
// deliberately NOT the fulfilment/payment vocabulary above. Payment status lives on
// orders.payment_status and is never written from this block.
const DELIVERY_STATUSES = [
  ["awaiting_assignment", "Awaiting assignment"],
  ["assigned", "Assigned"],
  ["accepted", "Accepted"],
  ["picked_up", "Picked up"],
  ["in_transit", "In transit"],
  ["delivered", "Delivered"],
  ["failed", "Failed"],
  ["returned", "Returned"],
] as const;
export default function OrdersPage() {
  const [rows, setRows] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  // Follow-ups are the reason to open Orders on a Monday morning; surfaced as a filter
  // rather than a separate page so the note and the order are never out of sync.
  const [followUpsOnly, setFollowUpsOnly] = useState(false);
  const [selected, setSelected] = useState<Order | null>(null);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [followUpDraft, setFollowUpDraft] = useState("");
  const [crmBusy, setCrmBusy] = useState(false);
  const [crmNotice, setCrmNotice] = useState("");
  const [nudgeBusy, setNudgeBusy] = useState(false);
  // Delivery block: rider options for assignment plus the order's latest timeline event.
  const [riderOptions, setRiderOptions] = useState<{ id: string; name: string; phone: string | null }[]>([]);
  const [deliveryStatus, setDeliveryStatus] = useState<string>("awaiting_assignment");
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [deliveryNotice, setDeliveryNotice] = useState("");
  const request = useRef(0);

  useEffect(() => {
    if (!SUPABASE_CONFIGURED) return;
    let cancelled = false;
    void (async () => {
      const { data } = await getSupabaseBrowserClient()
        .from("nextvo_riders")
        .select("id,name,phone")
        .eq("active", true)
        .order("name", { ascending: true })
        .limit(100);
      if (!cancelled) setRiderOptions((data ?? []) as { id: string; name: string; phone: string | null }[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Latest delivery event for the open order drives the status dropdown.
  useEffect(() => {
    if (!SUPABASE_CONFIGURED || !selected) {
      if (!selected) setDeliveryStatus("awaiting_assignment");
      return;
    }
    let cancelled = false;
    void (async () => {
      const { data } = await getSupabaseBrowserClient()
        .from("nextvo_delivery_events")
        .select("status")
        .eq("order_id", selected.id)
        .order("created_at", { ascending: false })
        .limit(1);
      if (!cancelled) setDeliveryStatus((data?.[0]?.status as string) ?? "awaiting_assignment");
    })();
    return () => {
      cancelled = true;
    };
  }, [selected]);

  async function assignRider(order: Order, riderId: string) {
    const rider = riderOptions.find((option) => option.id === riderId);
    if (!rider) return;
    setDeliveryBusy(true);
    setDeliveryNotice("");
    try {
      const client = getSupabaseBrowserClient();
      const { error: updateError } = await client
        .from("orders")
        .update({ rider_name: rider.name, rider_phone: rider.phone ?? "" })
        .eq("id", order.id);
      if (updateError) throw updateError;
      const { data: auth, error: authError } = await client.auth.getUser();
      if (authError || !auth.user) throw new Error("Your session is no longer valid. Sign in again.");
      const { error: eventError } = await client.from("nextvo_delivery_events").insert({
        admin_id: auth.user.id,
        order_id: order.id,
        rider_id: rider.id,
        status: "assigned",
        note: `Assigned to ${rider.name}`,
      });
      if (eventError) throw eventError;
      setSelected({ ...order, rider_name: rider.name, rider_phone: rider.phone ?? "" });
      setDeliveryStatus("assigned");
      setDeliveryNotice(`Assigned to ${rider.name}. Delivery event recorded.`);
    } catch (caught) {
      setError(`Rider assignment failed: ${safeError(caught)}`);
    } finally {
      setDeliveryBusy(false);
    }
  }

  async function recordDeliveryStatus(order: Order, status: string) {
    if (status === deliveryStatus) return;
    setDeliveryBusy(true);
    setDeliveryNotice("");
    try {
      const client = getSupabaseBrowserClient();
      const { data: auth, error: authError } = await client.auth.getUser();
      if (authError || !auth.user) throw new Error("Your session is no longer valid. Sign in again.");
      const riderId = riderOptions.find((rider) => rider.name === order.rider_name)?.id ?? null;
      const { error } = await client.from("nextvo_delivery_events").insert({
        admin_id: auth.user.id,
        order_id: order.id,
        rider_id: riderId,
        status,
        note: null,
      });
      if (error) throw error;
      setDeliveryStatus(status);
      setDeliveryNotice(`Delivery status recorded: ${status.replace(/_/g, " ")}.`);
    } catch (caught) {
      setError(`Delivery status was not recorded: ${safeError(caught)}`);
    } finally {
      setDeliveryBusy(false);
    }
  }
  const load = useCallback(async () => {
    const current = ++request.current;
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      let q = getSupabaseBrowserClient()
        .from("orders")
        .select(
          "id,tracking_code,customer_name,customer_email,customer_phone,delivery_address,delivery_city,delivery_state,delivery_note,status,payment_status,payment_plan,total_amount_ngn,balance_due_ngn,request_test_video,promo_gift_label,promo_free_delivery_applied,delivery_pin,rider_name,rider_phone,created_at,admin_note,follow_up_at,order_items(id,product_name,quantity,unit_price_ngn,line_total_ngn)",
        );
      if (filter !== "All") q = q.eq("status", filter);
      const { data, error } = await q.order("created_at", { ascending: false }).range(page * 50, page * 50 + 50);
      if (current !== request.current) return;
      if (error)
        setError(
          `${safeError(error)} Apply supabase/migrations/20261205100000_nextvo_control_center_settings_orders.sql to grant the admin read access.`,
        );
      else {
        const result = (data || []) as Order[];
        setHasMore(result.length > 50);
        setRows(result.slice(0, 50));
        setSelected((s) => (s ? result.find((o) => o.id === s.id) || null : s));
      }
    } catch (caught) {
      if (current === request.current) setError(`Could not load orders: ${safeError(caught)}`);
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [filter, page]);
  useEffect(() => {
    const guard = request;
    void load();
    return () => {
      guard.current++;
    };
  }, [load]);
  // Re-hydrate the CRM drafts only when the selection changes, so a live refresh does
  // not wipe a note the operator is halfway through typing.
  useEffect(() => {
    if (!selected) {
      setNoteDraft("");
      setFollowUpDraft("");
      return;
    }
    setNoteDraft(selected.admin_note ?? "");
    setFollowUpDraft(toLocalInputValue(selected.follow_up_at ? new Date(selected.follow_up_at) : null));
    setCrmNotice("");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on id only
  }, [selected?.id]);

  const shown = useMemo(
    () =>
      rows.filter(
        (o) =>
          query === "" ||
          `${o.tracking_code} ${o.customer_name} ${o.customer_email} ${o.customer_phone}`
            .toLowerCase()
            .includes(query.toLowerCase()),
      ),
    [rows, query],
  );

  const visible = useMemo(() => {
    if (!followUpsOnly) return shown;
    return shown.filter((order) => followUpState(order.follow_up_at) !== "none");
  }, [shown, followUpsOnly]);

  const dueCount = useMemo(
    () => rows.filter((order) => ["overdue", "today"].includes(followUpState(order.follow_up_at))).length,
    [rows],
  );
  /**
   * Saves the note and snooze on the order row itself. Both are optional and independent:
   * clearing the note must not silently clear the reminder, and vice versa.
   */
  async function saveCrm(order: Order) {
    setCrmBusy(true);
    setCrmNotice("");
    setError("");
    try {
      const followUp = parseLocalDateTime(followUpDraft);
      const note = normalizeNote(noteDraft);
      if (!followUp && followUpDraft.trim()) {
        throw new Error("That follow-up time is in the past. Choose a future time or clear it.");
      }
      const { data, error } = await getSupabaseBrowserClient()
        .from("orders")
        .update({ admin_note: note, follow_up_at: followUp ? followUp.toISOString() : null })
        .eq("id", order.id)
        .select(
          "id,tracking_code,customer_name,customer_email,customer_phone,delivery_address,delivery_city,delivery_state,delivery_note,status,payment_status,payment_plan,total_amount_ngn,balance_due_ngn,request_test_video,promo_gift_label,promo_free_delivery_applied,delivery_pin,rider_name,rider_phone,created_at,admin_note,follow_up_at,order_items(id,product_name,quantity,unit_price_ngn,line_total_ngn)",
        )
        .single();
      if (error) throw error;
      const saved = data as Order;
      setRows((current) => current.map((row) => (row.id === saved.id ? saved : row)));
      setSelected(saved);
      setCrmNotice(followUp ? "Note saved and follow-up scheduled." : "Note saved.");
    } catch (caught) {
      setError(`Could not save the note: ${safeError(caught)}`);
    } finally {
      setCrmBusy(false);
    }
  }

  /**
   * The message is composed on the server from the order row, never sent from here:
   * a client-supplied recipient or body would turn this into an open messaging relay.
   */
  async function sendNudge(order: Order) {
    const template = templateForStatus(order.status);
    if (!template) return;
    setNudgeBusy(true);
    setError("");
    setCrmNotice("");
    try {
      const response = await fetch("/api/notify/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id, template }),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; message?: string };
      if (!response.ok || !body.ok) throw new Error(body.error || `Notification failed (HTTP ${response.status}).`);
      setCrmNotice(body.message || `WhatsApp update sent to ${maskPhone(normalizePhone(order.customer_phone) || "")}.`);
    } catch (caught) {
      setError(`Could not send the WhatsApp update: ${safeError(caught)}`);
    } finally {
      setNudgeBusy(false);
    }
  }

  async function updateStatus(order: Order, status: string) {
    setBusy(order.id);
    setError("");
    try {
      const { data, error } = await getSupabaseBrowserClient()
        .from("orders")
        .update({ status })
        .eq("id", order.id)
        .select(
          "id,tracking_code,customer_name,customer_email,customer_phone,delivery_address,delivery_city,delivery_state,delivery_note,status,payment_status,payment_plan,total_amount_ngn,balance_due_ngn,request_test_video,promo_gift_label,promo_free_delivery_applied,delivery_pin,rider_name,rider_phone,created_at,admin_note,follow_up_at,order_items(id,product_name,quantity,unit_price_ngn,line_total_ngn)",
        )
        .single();
      if (error) throw error;
      const confirmed = data as Order;
      setRows((r) => r.map((o) => (o.id === confirmed.id ? confirmed : o)));
      setSelected((s) => (s?.id === confirmed.id ? confirmed : s));
      // Status changes are the moment the customer needs to hear from us, so the
      // follow-up prompt replaces the manual copy-paste-into-WhatsApp step.
      const template = templateForStatus(confirmed.status);
      if (template) setCrmNotice(`Status saved. You can now send the WhatsApp update for this order.`);
    } catch (caught) {
      setError(`Fulfilment status was not confirmed: ${safeError(caught)}`);
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">FULFILMENT</div>
          <h1>Orders</h1>
          <p>Checkout is currently disabled on the storefront; this view only shows existing database records.</p>
        </div>
        <button className="button ghost" onClick={load} disabled={loading}>
          <RefreshCw size={15} />
          Refresh
        </button>
      </div>
      <div className="notice warn" style={{ marginBottom: 15 }}>
        <ClipboardList size={17} />
        <div>
          <b>Checkout is disabled.</b> The legacy order payment field is read-only and cannot verify payment. Only
          trusted provider backend evidence appears under Payments.
        </div>
      </div>
      {error && (
        <div className="notice error" style={{ marginBottom: 15 }}>
          {error}
        </div>
      )}
      <div className="toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            className="input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search reference or customer"
          />
        </div>
        <div className="pill-row">
          <button
            className={`pill${followUpsOnly ? " active" : ""}`}
            onClick={() => setFollowUpsOnly((value) => !value)}
            title="Show only orders with a follow-up set"
          >
            <BellRing size={13} /> Due{dueCount ? ` (${dueCount})` : ""}
          </button>
          {["All", ...statuses].map((s) => (
            <button
              className={`pill${filter === s ? " active" : ""}`}
              key={s}
              onClick={() => {
                setPage(0);
                setFilter(s);
              }}
            >
              {s === "All" ? s : titleCase(s)}
            </button>
          ))}
        </div>
      </div>
      <div className="two-col">
        <section className="card">
          <div className="section-title">
            <h2>{loading ? "Loading…" : `${shown.length} existing order${shown.length === 1 ? "" : "s"}`}</h2>
            <span className="tag">50 per page</span>
          </div>
          {shown.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Order / customer</th>
                    <th>Total</th>
                    <th>Payment</th>
                    <th>Fulfilment</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((o) => (
                    <tr key={o.id} className="table-row-link" onClick={() => setSelected(o)}>
                      <td data-label="Order">
                        <Link href={`/orders/${o.id}`} onClick={(event) => event.stopPropagation()}>
                          <b>{o.tracking_code}</b>
                        </Link>
                        <div className="tag">
                          {o.customer_name} · {new Date(o.created_at).toLocaleDateString()}
                        </div>
                      </td>
                      <td data-label="Total">{formatMoney(o.total_amount_ngn)}</td>
                      <td data-label="Payment">
                        <span className={`status-badge ${paymentBadge(o.payment_status).tone}`}>
                          {paymentBadge(o.payment_status).label}
                        </span>
                        {o.request_test_video && (
                          <span className="status-badge amber" title="Buyer requested a pre-dispatch test video">
                            📹 Test video
                          </span>
                        )}
                        {o.promo_gift_label ? (
                          <span className="status-badge green" title={o.promo_gift_label}>
                            🎁 Gift
                          </span>
                        ) : null}
                      </td>
                      <td data-label="Fulfilment">
                        <span className="status-badge">{titleCase(o.status)}</span>
                        {o.follow_up_at &&
                          (() => {
                            const state = followUpState(o.follow_up_at);
                            return (
                              <span className={`status-badge ${state === "overdue" ? "danger" : "amber"}`}>
                                {describeFollowUp(state, o.follow_up_at)}
                              </span>
                            );
                          })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <ClipboardList size={20} />
              </div>
              <strong>{loading ? "Loading orders…" : "No order records available"}</strong>
              <p>We do not generate sample orders. Records will appear only if they exist in the shared database.</p>
            </div>
          )}
          <div className="actions" style={{ justifyContent: "space-between", marginTop: 12 }}>
            <button
              className="button small ghost"
              disabled={loading || page === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              Previous
            </button>
            <span className="tag">Page {page + 1}</span>
            <button className="button small ghost" disabled={loading || !hasMore} onClick={() => setPage((p) => p + 1)}>
              Next
            </button>
          </div>
        </section>
        <aside className="card">
          {selected ? (
            <>
              <div className="section-title">
                <div>
                  <h2>Order {selected.tracking_code}</h2>
                  <small>{new Date(selected.created_at).toLocaleString()}</small>
                </div>
                <button className="button small ghost" onClick={() => setSelected(null)}>
                  Close
                </button>
              </div>
              <div className="stat-line">
                <span>Customer</span>
                <b>{selected.customer_name}</b>
              </div>
              <div className="stat-line">
                <span>Email</span>
                <b>{selected.customer_email}</b>
              </div>
              <div className="stat-line">
                <span>Phone</span>
                <b>{selected.customer_phone}</b>
              </div>
              <div className="stat-line">
                <span>Delivery</span>
                <b>
                  {[selected.delivery_address, selected.delivery_city, selected.delivery_state]
                    .filter(Boolean)
                    .join(", ") || "Not recorded"}
                </b>
              </div>
              <div className="stat-line">
                <span>Stored payment field</span>
                <b>{paymentBadge(selected.payment_status).label}</b>
              </div>
              <div className="subtle-divider" style={{ margin: "15px 0" }} />
              <b>Order items</b>
              {selected.order_items?.length ? (
                selected.order_items.map((item) => (
                  <div className="stat-line" key={item.id}>
                    <span>
                      {item.product_name} × {item.quantity}
                    </span>
                    <b>{formatMoney(item.line_total_ngn)}</b>
                  </div>
                ))
              ) : (
                <p className="helper">No item lines recorded.</p>
              )}
              <div className="stat-line">
                <span>Order total</span>
                <b>{formatMoney(selected.total_amount_ngn)}</b>
              </div>
              <div className="field" style={{ marginTop: 16 }}>
                <label>Fulfilment status</label>
                <select
                  className="select"
                  value={selected.status}
                  disabled={busy === selected.id}
                  onChange={(e) => void updateStatus(selected, e.target.value)}
                >
                  {statuses.map((s) => (
                    <option key={s} value={s}>
                      {titleCase(s)}
                    </option>
                  ))}
                </select>
                <span className="field-note">
                  This stored field is read-only and is not proof of payment. A verified event must come from the
                  trusted provider backend and appears under Payments.
                </span>
              </div>
              <div className="subtle-divider" style={{ margin: "15px 0" }} />
              <b>Delivery</b>
              <div className="field" style={{ marginTop: 10 }}>
                <label>Assigned rider</label>
                <select
                  className="select"
                  value={riderOptions.find((r) => r.name === selected.rider_name)?.id ?? ""}
                  disabled={deliveryBusy}
                  onChange={(event) => void assignRider(selected, event.target.value)}
                >
                  <option value="">{selected.rider_name || "Not assigned"}</option>
                  {riderOptions
                    .filter((rider) => rider.name !== selected.rider_name)
                    .map((rider) => (
                      <option key={rider.id} value={rider.id}>
                        {rider.name}
                        {rider.phone ? ` · ${rider.phone}` : ""}
                      </option>
                    ))}
                </select>
                <span className="field-note">
                  Writes the rider onto the order (the packing slip keeps working) and appends an &quot;assigned&quot;
                  event to the delivery timeline.
                </span>
              </div>
              <div className="field">
                <label>Delivery status</label>
                <select
                  className="select"
                  value={deliveryStatus}
                  disabled={deliveryBusy}
                  onChange={(event) => void recordDeliveryStatus(selected, event.target.value)}
                >
                  {DELIVERY_STATUSES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <span className="field-note">
                  Append-only timeline; every change is stored as a timestamped event with who recorded it. This never
                  changes the fulfilment or payment status above.
                </span>
              </div>
              {deliveryNotice && (
                <div className="notice" style={{ marginTop: 8 }}>
                  {deliveryNotice}
                </div>
              )}
              <div className="subtle-divider" style={{ margin: "15px 0" }} />
              <b>Customer follow-up</b>
              <div className="field" style={{ marginTop: 10 }}>
                <label>Internal note</label>
                <textarea
                  className="input"
                  rows={3}
                  maxLength={500}
                  value={noteDraft}
                  placeholder="Called about delivery address; prefers evening drop-off."
                  onChange={(event) => setNoteDraft(event.target.value)}
                />
                <span className="field-note">Visible to admins only, stored on the order.</span>
              </div>
              <div className="field">
                <label>Follow up by</label>
                <input
                  className="input"
                  type="datetime-local"
                  value={followUpDraft}
                  onChange={(event) => setFollowUpDraft(event.target.value)}
                />
                <span className="field-note">
                  {selected.follow_up_at
                    ? describeFollowUp(followUpState(selected.follow_up_at), selected.follow_up_at)
                    : "No reminder set."}
                </span>
              </div>
              <div className="actions" style={{ marginTop: 10 }}>
                <button className="button small" disabled={crmBusy} onClick={() => void saveCrm(selected)}>
                  {crmBusy ? "Saving…" : "Save note"}
                </button>
                {templateForStatus(selected.status) && (
                  <button
                    className="button small ghost"
                    disabled={nudgeBusy}
                    onClick={() => void sendNudge(selected)}
                    title="Sends a WhatsApp message built from this order"
                  >
                    <MessageCircle size={14} /> {nudgeBusy ? "Sending…" : "WhatsApp update"}
                  </button>
                )}
              </div>
              <p className="field-note" style={{ marginTop: 8 }}>
                {WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS.replace(
                  "WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID",
                  "WhatsApp keys",
                )}
              </p>
              {crmNotice && (
                <div className="notice" style={{ marginTop: 10 }}>
                  <BellRing size={15} />
                  <div>{crmNotice}</div>
                </div>
              )}
              {selected.delivery_note && <p className="helper">Delivery note: {selected.delivery_note}</p>}
            </>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <ClipboardList size={20} />
              </div>
              <strong>Select an order</strong>
              <p>
                View the recorded customer, delivery and item details. Fulfilment status changes are audited by Supabase
                policies.
              </p>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}
