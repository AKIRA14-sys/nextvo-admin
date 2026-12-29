"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  Copy,
  ExternalLink,
  Gift,
  KeyRound,
  Loader2,
  MessageCircle,
  Printer,
  QrCode,
  RefreshCw,
  Save,
  Truck,
  Video,
} from "lucide-react";
import QRCode from "qrcode";
import { useToast } from "@/components/Toast";
import PreorderLocalFeePanel from "@/components/PreorderLocalFeePanel";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { STOREFRONT_URL, SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError, titleCase } from "@/lib/format";
import { toLocalInputValue, describeFollowUp, followUpState, normalizeNote, parseLocalDateTime } from "@/lib/crm";
import { normalizePhone } from "@/lib/phone";
import {
  balanceLink,
  balanceLinkMessage,
  dispatchBlocker,
  isValidDeliveryPin,
  moneyBreakdown,
  packingAlerts,
  paymentBadge,
  paymentPlanLabel,
  preDispatchVideoMessage,
  riderSlipLink,
  safeBalanceToken,
  storefrontOrigin,
} from "@/lib/orders-dispatch";

/**
 * Order detail: dispatch, rider PIN, balance QR and packing instructions.
 *
 * Writes go through nextvo_admin_dispatch_order, an admin-guarded definer function with a
 * narrow column list — the dispatch form cannot touch prices or payment state. Reads go
 * through nextvo_admin_order_detail, which is required because the storefront revoked all
 * table access to `orders` and `order_items` and only an admin-selected RLS policy grants
 * reads back.
 *
 * Every amount on this page is Naira. No supplier or sourcing field is read or shown.
 */

type OrderDetail = {
  order: Record<string, unknown> & {
    id: string;
    tracking_code: string;
    customer_name: string;
    customer_email: string;
    customer_phone: string;
    delivery_address: string;
    delivery_city: string;
    delivery_state: string;
    delivery_note: string;
    status: string;
    payment_status: string;
    payment_plan: string;
    subtotal_amount_ngn: number;
    shipping_fee_ngn: number;
    total_amount_ngn: number;
    commitment_fee_ngn: number;
    amount_paid_ngn: number;
    balance_due_ngn: number;
    balance_payment_token: string | null;
    delivery_pin: string;
    request_test_video: boolean;
    promo_free_delivery_applied: boolean;
    promo_gift_label: string;
    rider_name: string;
    rider_phone: string;
    shipping_zone_name: string;
    created_at: string;
    admin_note: string | null;
    follow_up_at: string | null;
  };
  items: {
    id: string;
    product_name: string;
    variant_label: string | null;
    sku: string | null;
    unit_price_ngn: number;
    quantity: number;
    line_total_ngn: number;
  }[];
  promo_confirmed_orders: number;
};

const STATUSES = ["awaiting_payment", "confirmed", "processing", "shipped", "delivered", "cancelled"];

export default function OrderDetailPage() {
  const params = useParams<{ id: string }>();
  const orderId = params?.id;
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [riderName, setRiderName] = useState("");
  const [riderPhone, setRiderPhone] = useState("");
  const [status, setStatus] = useState("confirmed");
  const [pin, setPin] = useState("");
  const [saving, setSaving] = useState(false);
  const [qr, setQr] = useState("");
  const [note, setNote] = useState("");
  const [followUp, setFollowUp] = useState("");
  const [crmSaving, setCrmSaving] = useState(false);
  const toast = useToast();

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED || !orderId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_order_detail", {
        p_order_id: orderId,
      });
      if (rpcError) throw rpcError;
      const payload = data as OrderDetail | null;
      if (!payload) throw new Error("This order could not be found, or your admin session has no access to it.");
      setDetail(payload);
      setRiderName(payload.order.rider_name ?? "");
      setRiderPhone(payload.order.rider_phone ?? "");
      setStatus(payload.order.status);
      setPin(payload.order.delivery_pin ?? "");
      setNote(payload.order.admin_note ?? "");
      setFollowUp(toLocalInputValue(payload.order.follow_up_at ? new Date(payload.order.follow_up_at) : null));
    } catch (caught) {
      setError(
        `${safeError(caught)} Apply supabase/migrations/20261205100000_nextvo_control_center_settings_orders.sql to enable order dispatch.`,
      );
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  useEffect(() => {
    void load();
  }, [load]);

  const order = detail?.order;
  const token = useMemo(() => safeBalanceToken(order?.balance_payment_token ?? null), [order?.balance_payment_token]);
  const origin = storefrontOrigin(STOREFRONT_URL);
  const badge = paymentBadge(order?.payment_status);
  const money = useMemo(() => moneyBreakdown(order ?? {}), [order]);
  const alerts = useMemo(() => (order ? packingAlerts(order) : []), [order]);
  const whatsapp = order ? normalizePhone(order.customer_phone) : null;

  // Rendered in the browser: the QR only needs to exist on the operator's screen and in a
  // print dialog, so there is no reason to round-trip it through the server.
  useEffect(() => {
    if (!token) {
      setQr("");
      return;
    }
    let active = true;
    QRCode.toDataURL(riderSlipLink(origin, token), { margin: 1, width: 260, errorCorrectionLevel: "M" })
      .then((url) => {
        if (active) setQr(url);
      })
      .catch(() => {
        if (active) setQr("");
      });
    return () => {
      active = false;
    };
  }, [token, origin]);

  async function saveDispatch() {
    if (!order) return;
    const blocker = dispatchBlocker(riderName, status);
    if (blocker) {
      toast.show(blocker, "error");
      return;
    }
    if (!isValidDeliveryPin(pin)) {
      toast.show("The rider verification PIN must be exactly 4 digits.", "error");
      return;
    }
    setSaving(true);
    try {
      const { error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_dispatch_order", {
        p_order_id: order.id,
        p_rider_name: riderName.trim(),
        p_rider_phone: riderPhone.trim(),
        p_status: status,
        p_delivery_pin: pin.trim(),
      });
      if (rpcError) throw rpcError;
      await load();
      toast.show("Dispatch details saved. The customer's tracking page updates immediately.");
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setSaving(false);
    }
  }

  async function generateToken() {
    if (!order) return;
    setSaving(true);
    try {
      const { error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_ensure_balance_token", {
        p_order_id: order.id,
      });
      if (rpcError) throw rpcError;
      await load();
      toast.show("Balance link generated.");
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setSaving(false);
    }
  }

  async function saveCrm() {
    if (!order) return;
    const parsed = parseLocalDateTime(followUp);
    if (!parsed && followUp.trim()) {
      toast.show("That follow-up time is in the past. Choose a future time or clear it.", "error");
      return;
    }
    setCrmSaving(true);
    try {
      const { error: updateError } = await getSupabaseBrowserClient()
        .from("orders")
        .update({ admin_note: normalizeNote(note), follow_up_at: parsed ? parsed.toISOString() : null })
        .eq("id", order.id);
      if (updateError) throw updateError;
      await load();
      toast.show("Note saved.");
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setCrmSaving(false);
    }
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.show(`${label} copied.`);
    } catch {
      toast.show("Could not access the clipboard. Select and copy the text manually.", "error");
    }
  }

  function printSlip() {
    // A dedicated print stylesheet in globals.css hides everything except .rider-slip.
    window.print();
  }

  if (loading) return <p className="helper">Loading order…</p>;

  if (error || !order) {
    return (
      <>
        <div className="page-heading">
          <div>
            <Link className="button small ghost" href="/orders">
              <ArrowLeft size={14} /> All orders
            </Link>
            <h1>Order not available</h1>
          </div>
        </div>
        <div className="notice error" role="alert">
          <AlertTriangle size={17} />
          <div>{error || "This order could not be loaded."}</div>
        </div>
        <button className="button" onClick={() => void load()}>
          <RefreshCw size={15} /> Try again
        </button>
      </>
    );
  }

  const customerWhatsApp = whatsapp
    ? `https://wa.me/${whatsapp}?text=${encodeURIComponent(preDispatchVideoMessage(order.customer_name, order.tracking_code))}`
    : null;
  const balanceUrl = token ? balanceLink(origin, token) : null;
  const slipUrl = token ? riderSlipLink(origin, token) : null;

  return (
    <>
      <div className="page-heading no-print">
        <div>
          <Link className="button small ghost" href="/orders">
            <ArrowLeft size={14} /> All orders
          </Link>
          <div className="eyebrow">ORDER {order.tracking_code}</div>
          <h1>{order.customer_name}</h1>
          <p>
            {formatMoney(order.total_amount_ngn)} · {paymentPlanLabel(order.payment_plan)} ·{" "}
            {new Date(order.created_at).toLocaleString()}
          </p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void load()}>
            <RefreshCw size={15} /> Refresh
          </button>
          {customerWhatsApp && (
            <a className="button" href={customerWhatsApp} target="_blank" rel="noreferrer">
              <MessageCircle size={15} /> Open buyer on WhatsApp
            </a>
          )}
        </div>
      </div>

      <div className="no-print">
        <div className="actions" style={{ marginBottom: 14 }}>
          <span className={`status-badge ${badge.tone}`}>{badge.label}</span>
          <span className="status-badge">{titleCase(order.status)}</span>
          {order.request_test_video && (
            <span className="status-badge amber">
              <Video size={13} /> Buyer requested pre-dispatch test video
            </span>
          )}
        </div>

        {alerts.length > 0 && (
          <div className="notice warn" style={{ marginBottom: 16 }}>
            <Gift size={17} />
            <div>
              {alerts.map((alert) => (
                <div key={alert.kind}>
                  <b>{alert.text}</b>
                </div>
              ))}
            </div>
          </div>
        )}

        <PreorderLocalFeePanel orderId={order.id} onOrderChanged={load} hideOnUnavailable />

        {order.request_test_video && customerWhatsApp && (
          <section className="card" style={{ marginBottom: 16 }}>
            <div className="section-title">
              <h2>Pre-dispatch test video</h2>
              <Video size={18} color="#76a2ff" />
            </div>
            <p className="helper">
              Record the item working and packed, then use this button — the WhatsApp message names the buyer and their
              tracking code.
            </p>
            <a className="button primary small" href={customerWhatsApp} target="_blank" rel="noreferrer">
              <MessageCircle size={14} /> Send on WhatsApp
            </a>
          </section>
        )}

        <div className="two-col">
          <section className="card">
            <div className="section-title">
              <h2>Delivery &amp; dispatch</h2>
              <Truck size={18} color="#76a2ff" />
            </div>
            <div className="field">
              <label htmlFor="rider-name">Rider name</label>
              <input
                id="rider-name"
                className="input"
                value={riderName}
                onChange={(e) => setRiderName(e.target.value)}
                placeholder="e.g. Musa"
              />
            </div>
            <div className="field">
              <label htmlFor="rider-phone">Rider phone</label>
              <input
                id="rider-phone"
                className="input"
                value={riderPhone}
                onChange={(e) => setRiderPhone(e.target.value)}
                placeholder="0803…"
              />
            </div>
            <div className="field">
              <label htmlFor="order-status">Fulfilment status</label>
              <select id="order-status" className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
                {STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {titleCase(value)}
                  </option>
                ))}
              </select>
              <p className="field-note">Saving as shipped moves the customer&apos;s live 4-step tracking timeline.</p>
            </div>
            <div className="field">
              <label htmlFor="delivery-pin">
                <KeyRound size={13} /> Rider verification PIN
              </label>
              <input
                id="delivery-pin"
                className="input"
                inputMode="numeric"
                maxLength={4}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                placeholder="4 digits"
              />
              <p className="field-note">The rider must match this PIN before handover.</p>
            </div>
            <div className="actions">
              <button className="button primary small" onClick={() => void saveDispatch()} disabled={saving}>
                <Save size={14} /> {saving ? "Saving…" : "Save dispatch"}
              </button>
            </div>
          </section>

          <section className="card">
            <div className="section-title">
              <h2>Payment</h2>
              <span className={`status-badge ${badge.tone}`}>{titleCase(order.payment_status)}</span>
            </div>
            <div className="stat-line">
              <span>Items subtotal</span>
              <b>{formatMoney(money.subtotal)}</b>
            </div>
            <div className="stat-line">
              <span>Delivery ({order.shipping_zone_name || "zone"})</span>
              <b>{money.shipping === 0 ? "₦0 (free)" : formatMoney(money.shipping)}</b>
            </div>
            <div className="stat-line">
              <span>Order total</span>
              <b>{formatMoney(money.total)}</b>
            </div>
            <div className="subtle-divider" style={{ margin: "10px 0" }} />
            <div className="stat-line">
              <span>Commitment fee</span>
              <b>{formatMoney(money.commitment)}</b>
            </div>
            <div className="stat-line">
              <span>Amount paid</span>
              <b>{formatMoney(money.paid)}</b>
            </div>
            <div className="stat-line">
              <span>Balance due on delivery</span>
              <b>{money.balanceDue > 0 ? formatMoney(money.balanceDue) : "₦0"}</b>
            </div>

            {order.payment_plan === "pay_on_delivery" && (
              <>
                <div className="subtle-divider" style={{ margin: "12px 0" }} />
                <b>Rider balance QR</b>
                {token ? (
                  <>
                    <div className="rider-qr">
                      {qr ? (
                        <img
                          src={qr}
                          alt={`Balance payment QR for order ${order.tracking_code}`}
                          width={180}
                          height={180}
                        />
                      ) : (
                        <Loader2 className="spin" />
                      )}
                      <p className="field-note">
                        The customer scans this to pay the balance; the rider slip appends ?rider=1.
                      </p>
                    </div>
                    <div className="actions">
                      <button className="button small ghost" onClick={() => void copy(balanceUrl!, "Balance link")}>
                        <Copy size={14} /> Copy balance link
                      </button>
                      {customerWhatsApp && (
                        <a
                          className="button small"
                          href={`https://wa.me/${whatsapp}?text=${encodeURIComponent(
                            balanceLinkMessage(order.customer_name, order.tracking_code, balanceUrl!, money.balanceDue),
                          )}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <MessageCircle size={14} /> Send balance link
                        </a>
                      )}
                      <a className="button small ghost" href={slipUrl!} target="_blank" rel="noreferrer">
                        <ExternalLink size={14} /> Open rider slip
                      </a>
                      <button className="button small ghost" onClick={printSlip}>
                        <Printer size={14} /> Print slip
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="field-note">No balance link exists for this order yet.</p>
                    <button className="button small" onClick={() => void generateToken()} disabled={saving}>
                      <QrCode size={14} /> Generate balance link
                    </button>
                  </>
                )}
              </>
            )}
          </section>
        </div>

        <section className="card" style={{ marginTop: 16 }}>
          <div className="section-title">
            <h2>Items</h2>
            <span className="tag">
              {detail.items.length} line{detail.items.length === 1 ? "" : "s"}
            </span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Qty</th>
                  <th>Unit price</th>
                  <th>Line total</th>
                </tr>
              </thead>
              <tbody>
                {detail.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <b>{item.product_name}</b>
                      {item.variant_label && <div className="tag">{item.variant_label}</div>}
                    </td>
                    <td>{item.quantity}</td>
                    <td>{formatMoney(item.unit_price_ngn)}</td>
                    <td>{formatMoney(item.line_total_ngn)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card" style={{ marginTop: 16 }}>
          <div className="section-title">
            <h2>Customer &amp; notes</h2>
          </div>
          <div className="stat-line">
            <span>Phone</span>
            <b>{order.customer_phone}</b>
          </div>
          <div className="stat-line">
            <span>Email</span>
            <b>{order.customer_email}</b>
          </div>
          <div className="stat-line">
            <span>Address</span>
            <b>{[order.delivery_address, order.delivery_city, order.delivery_state].filter(Boolean).join(", ")}</b>
          </div>
          {order.delivery_note && <p className="helper">Delivery note: {order.delivery_note}</p>}
          <div className="field">
            <label htmlFor="admin-note">Internal note</label>
            <textarea
              id="admin-note"
              className="input"
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Called about delivery; prefers evening drop-off."
            />
          </div>
          <div className="field">
            <label htmlFor="follow-up">Follow up by</label>
            <input
              id="follow-up"
              className="input"
              type="datetime-local"
              value={followUp}
              onChange={(e) => setFollowUp(e.target.value)}
            />
            <p className="field-note">
              {order.follow_up_at
                ? describeFollowUp(followUpState(order.follow_up_at), order.follow_up_at)
                : "No reminder set."}
            </p>
          </div>
          <button className="button small" onClick={() => void saveCrm()} disabled={crmSaving}>
            <Save size={14} /> {crmSaving ? "Saving…" : "Save note"}
          </button>
        </section>
      </div>

      {/* Printable rider slip. Hidden on screen, the only thing that prints. */}
      <section className="rider-slip">
        <h2>NEXTVO — Rider Dispatch Slip</h2>
        <p className="slip-tracking">Order {order.tracking_code}</p>
        <p>
          <b>Deliver to:</b> {order.customer_name} · {order.customer_phone}
        </p>
        <p>
          <b>Address:</b> {[order.delivery_address, order.delivery_city, order.delivery_state].join(", ")}
        </p>
        <p>
          <b>Rider:</b> {order.rider_name || "—"} · {order.rider_phone || "—"}
        </p>
        <p className="slip-pin">
          <b>Verification PIN:</b> {order.delivery_pin || "—"}
        </p>
        {money.balanceDue > 0 && (
          <p className="slip-balance">
            <b>COLLECT BALANCE: {formatMoney(money.balanceDue)}</b>
          </p>
        )}
        {qr && slipUrl && (
          <>
            <img src={qr} alt="Balance payment QR" width={200} height={200} />
            <p className="slip-url">{slipUrl}</p>
          </>
        )}
        <p className="slip-note">Customer may inspect the package before paying the balance.</p>
      </section>

      {toast.element}
    </>
  );
}
