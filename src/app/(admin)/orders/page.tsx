"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ClipboardList, RefreshCw, Search } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError, titleCase } from "@/lib/format";

type Order = {
  id: string;
  tracking_code: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  delivery_address: string;
  city: string;
  state_region: string;
  delivery_note: string;
  status: string;
  payment_status: string;
  total_amount_ngn: number;
  created_at: string;
  order_items: { id: string; product_name: string; quantity: number; unit_price_ngn: number; line_total_ngn: number }[];
};
const statuses = ["awaiting_payment", "confirmed", "processing", "shipped", "delivered", "cancelled"];
export default function OrdersPage() {
  const [rows, setRows] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const [selected, setSelected] = useState<Order | null>(null);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const request = useRef(0);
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
          "id,tracking_code,customer_name,customer_email,customer_phone,delivery_address,city,state_region,delivery_note,status,payment_status,total_amount_ngn,created_at,order_items(id,product_name,quantity,unit_price_ngn,line_total_ngn)",
        );
      if (filter !== "All") q = q.eq("status", filter);
      const { data, error } = await q.order("created_at", { ascending: false }).range(page * 50, page * 50 + 50);
      if (current !== request.current) return;
      if (error) setError(`${safeError(error)} Customer/order read policies may not be enabled yet.`);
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
  async function updateStatus(order: Order, status: string) {
    setBusy(order.id);
    setError("");
    try {
      const { data, error } = await getSupabaseBrowserClient()
        .from("orders")
        .update({ status })
        .eq("id", order.id)
        .select(
          "id,tracking_code,customer_name,customer_email,customer_phone,delivery_address,city,state_region,delivery_note,status,payment_status,total_amount_ngn,created_at,order_items(id,product_name,quantity,unit_price_ngn,line_total_ngn)",
        )
        .single();
      if (error) throw error;
      const confirmed = data as Order;
      setRows((r) => r.map((o) => (o.id === confirmed.id ? confirmed : o)));
      setSelected((s) => (s?.id === confirmed.id ? confirmed : s));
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
                    <th>Stored payment field</th>
                    <th>Fulfilment</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((o) => (
                    <tr key={o.id} className="table-row-link" onClick={() => setSelected(o)}>
                      <td data-label="Order">
                        <b>{o.tracking_code}</b>
                        <div className="tag">
                          {o.customer_name} · {new Date(o.created_at).toLocaleDateString()}
                        </div>
                      </td>
                      <td data-label="Total">{formatMoney(o.total_amount_ngn)}</td>
                      <td data-label="Payment">
                        <span className="status-badge amber">{titleCase(o.payment_status)} · unverified</span>
                      </td>
                      <td data-label="Fulfilment">
                        <span className="status-badge">{titleCase(o.status)}</span>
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
                  {[selected.delivery_address, selected.city, selected.state_region].filter(Boolean).join(", ") ||
                    "Not recorded"}
                </b>
              </div>
              <div className="stat-line">
                <span>Stored payment field</span>
                <b>{titleCase(selected.payment_status)} · unverified</b>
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
