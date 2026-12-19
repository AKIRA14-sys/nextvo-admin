"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, RefreshCw, Search, Truck } from "lucide-react";

/**
 * Pre-Order Orders — the dashboard and the list.
 *
 * Every number on the cards is a count of rows that exist in `nextvo_order_item_fulfilment`
 * (read bounded, and flagged `capped` if the bound was hit rather than quietly under-
 * reporting). Payment dates come from the verified ledger; the client-reported
 * `orders.payment_status` is never used to say an order was paid.
 *
 * Supplier cost and estimated profit are shown because this screen is admin-only and the
 * API refuses to answer anyone else — they are never part of a customer-facing payload.
 */

type Counts = {
  total: number;
  awaiting_payment: number;
  preorder_confirmed: number;
  waiting_to_order: number;
  ordered_from_supplier: number;
  awaiting_supplier_dispatch: number;
  in_transit_from_china: number;
  arrived_in_nigeria: number;
  with_speedaf: number;
  out_for_delivery: number;
  delivered: number;
  delayed: number;
  cancelled: number;
  refunded: number;
};

type OrderRow = {
  order_item_id: string;
  order_id: string;
  status: string | null;
  customer_name: string;
  customer_contact: { email: string; phone: string | null; authorised: boolean };
  tracking_code: string;
  product_name: string;
  quantity: number;
  selling_price_ngn: number | null;
  supplier_cost_ngn: number | null;
  estimated_profit_ngn: number | null;
  paid_at: string | null;
  payment_verified: boolean;
  created_at: string;
  supplier_tracking_number: string | null;
  speedaf_tracking_number: string | null;
  estimated_delivery_date: string | null;
};

type ListResponse = {
  ok: boolean;
  error?: string;
  counts: Counts;
  capped?: boolean;
  total: number;
  page: number;
  page_size: number;
  orders: OrderRow[];
};

/** The brief's card order; `cancelled_or_refunded` is one card over two statuses. */
const CARDS: { key: string; label: string; states: (keyof Counts)[] }[] = [
  { key: "all", label: "Total pre-orders", states: ["total"] },
  { key: "waiting_to_order", label: "Awaiting supplier orders", states: ["waiting_to_order"] },
  { key: "ordered_from_supplier", label: "Ordered from suppliers", states: ["ordered_from_supplier"] },
  { key: "in_transit_from_china", label: "In transit from China", states: ["in_transit_from_china"] },
  { key: "arrived_in_nigeria", label: "Arrived in Nigeria", states: ["arrived_in_nigeria"] },
  { key: "with_speedaf", label: "With Speedaf", states: ["with_speedaf"] },
  { key: "out_for_delivery", label: "Out for delivery", states: ["out_for_delivery"] },
  { key: "delivered", label: "Delivered", states: ["delivered"] },
  { key: "delayed", label: "Delayed", states: ["delayed"] },
  { key: "cancelled_or_refunded", label: "Cancelled & refunded", states: ["cancelled", "refunded"] },
];

const STATUS_LABELS: Record<string, string> = {
  awaiting_payment: "Awaiting payment",
  preorder_confirmed: "Pre-order confirmed",
  waiting_to_order: "Waiting to order",
  ordered_from_supplier: "Ordered from supplier",
  awaiting_supplier_dispatch: "Awaiting supplier dispatch",
  in_transit_from_china: "In transit from China",
  arrived_in_nigeria: "Arrived in Nigeria",
  with_speedaf: "With Speedaf",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  delayed: "Delayed",
  cancelled: "Cancelled",
  refunded: "Refunded",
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

const PAGE_SIZE = 25;

export default function PreorderOrdersPage() {
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [total, setTotal] = useState(0);
  const [capped, setCapped] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(0);
  const requestId = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    setPage(0);
  }, [status, debouncedSearch]);

  const load = useCallback(async () => {
    const id = (requestId.current += 1);
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page + 1), page_size: String(PAGE_SIZE) });
      if (status && status !== "all") params.set("status", status);
      if (debouncedSearch) params.set("search", debouncedSearch);
      const response = await fetch(`/api/preorders/orders?${params.toString()}`, {
        headers: { accept: "application/json" },
      });
      const payload = (await response.json().catch(() => null)) as ListResponse | null;
      if (id !== requestId.current) return;
      if (!response.ok || !payload?.ok) {
        setError(payload?.error || `Could not load pre-order orders (${response.status}).`);
        setRows([]);
        return;
      }
      setError("");
      setRows(payload.orders);
      setCounts(payload.counts);
      setTotal(payload.total);
      setCapped(Boolean(payload.capped));
    } catch {
      if (id === requestId.current)
        setError("The pre-order orders could not be loaded. Check the connection and retry.");
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [status, debouncedSearch, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">PRE-ORDER FULFILMENT</div>
          <h1>Pre-Order Orders</h1>
          <p>
            Every pre-order line with its real status, payment verification, tracking and Admin-only cost and profit.
            Figures count rows in Supabase — nothing here is estimated.
          </p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
          <Link className="button" href="/preorders">
            <Truck size={15} /> Pre-Order Products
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
      {capped && (
        <div className="notice warn" role="status" style={{ marginBottom: 14 }}>
          <AlertTriangle size={17} /> Counts were scanned over the most recent 5,000 pre-order rows only. Older rows are
          not included in these cards.
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))",
          gap: 10,
          marginBottom: 18,
        }}
      >
        {CARDS.map((card) => {
          const value = counts ? card.states.reduce((sum, key) => sum + (counts[key] ?? 0), 0) : null;
          const active = status === card.key || (card.key === "all" && status === "all");
          return (
            <button
              key={card.key}
              type="button"
              className="card"
              onClick={() => setStatus(card.key)}
              style={{
                textAlign: "left",
                cursor: "pointer",
                padding: 14,
                border: active ? "2px solid var(--accent, #111)" : "1px solid var(--border, #e5e5e5)",
              }}
            >
              <div style={{ fontSize: 12, opacity: 0.7 }}>{card.label}</div>
              <div style={{ fontSize: 26, fontWeight: 700, marginTop: 4 }}>{value === null ? "…" : value}</div>
            </button>
          );
        })}
      </div>

      <div className="toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            className="input"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search customer, order code, product or tracking…"
          />
        </div>
        <div className="field" style={{ minWidth: 240 }}>
          <label>Status</label>
          <select className="input" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="all">All pre-order statuses</option>
            <option value="awaiting_payment">Awaiting payment</option>
            {Object.entries(STATUS_LABELS)
              .filter(([key]) => key !== "awaiting_payment")
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            <option value="cancelled_or_refunded">Cancelled or refunded</option>
          </select>
        </div>
      </div>

      <div className="card" style={{ padding: 12 }}>
        <div className="section-title" style={{ padding: "4px 6px 7px" }}>
          <h2>{loading ? "Loading pre-orders…" : `${total} line${total === 1 ? "" : "s"}`}</h2>
          <span className="tag">
            Page {page + 1} of {pageCount} · contact details visible to administrators only
          </span>
        </div>

        {rows.length === 0 && !loading && !error ? (
          <p className="helper" style={{ padding: "8px 6px" }}>
            No pre-order lines matched. Pre-order lines appear here automatically when an order containing a pre-order
            product is placed.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Product</th>
                  <th>Qty</th>
                  <th>Selling price</th>
                  <th>Supplier cost</th>
                  <th>Est. profit</th>
                  <th>Date paid</th>
                  <th>Fulfilment status</th>
                  <th>Tracking</th>
                  <th>Est. delivery</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.order_item_id}>
                    <td>
                      <Link href={`/preorders/orders/${row.order_id}`} style={{ fontWeight: 600 }}>
                        {row.tracking_code}
                      </Link>
                      <div className="tag">{new Date(row.created_at).toLocaleDateString("en-NG")}</div>
                    </td>
                    <td>
                      {row.customer_name || "—"}
                      <div className="tag">
                        {row.customer_contact.phone || row.customer_contact.email || "no contact"}
                      </div>
                    </td>
                    <td>
                      {row.product_name}
                      {row.supplier_tracking_number && (
                        <div className="tag">supplier: {row.supplier_tracking_number}</div>
                      )}
                      {row.speedaf_tracking_number && <div className="tag">speedaf: {row.speedaf_tracking_number}</div>}
                    </td>
                    <td>{row.quantity}</td>
                    <td>{money(row.selling_price_ngn)}</td>
                    <td>{money(row.supplier_cost_ngn)}</td>
                    <td>{money(row.estimated_profit_ngn)}</td>
                    <td>
                      {row.payment_verified ? (
                        when(row.paid_at)
                      ) : (
                        <span className="status-badge amber">not verified</span>
                      )}
                    </td>
                    <td>
                      <span className="status-badge">
                        {row.status ? (STATUS_LABELS[row.status] ?? row.status) : "Awaiting payment"}
                      </span>
                    </td>
                    <td>
                      {row.supplier_tracking_number || row.speedaf_tracking_number ? (
                        <>
                          {row.supplier_tracking_number && <div>{row.supplier_tracking_number}</div>}
                          {row.speedaf_tracking_number && (
                            <div className="tag">Speedaf: {row.speedaf_tracking_number}</div>
                          )}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>{row.estimated_delivery_date ?? "—"}</td>
                    <td>
                      <Link className="button small ghost" href={`/preorders/orders/${row.order_id}`}>
                        Open
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pageCount > 1 && (
          <div className="actions" style={{ justifyContent: "space-between", marginTop: 10 }}>
            <button className="button small ghost" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>
              Previous
            </button>
            <span className="tag">
              Page {page + 1} of {pageCount}
            </span>
            <button
              className="button small ghost"
              disabled={page + 1 >= pageCount}
              onClick={() => setPage((value) => value + 1)}
            >
              Next
            </button>
          </div>
        )}
      </div>
    </>
  );
}
