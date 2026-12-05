"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Boxes, History, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";
import { DEFAULT_LOW_STOCK_THRESHOLD, readLowStockThreshold } from "@/lib/store-settings";

type Product = {
  id: string;
  name: string;
  slug: string;
  stock_quantity: number;
  price_ngn: number;
  sku?: string | null;
  active: boolean;
  image_url: string | null;
};
type HistoryRow = {
  id: string;
  previous_quantity: number;
  change_quantity: number;
  new_quantity: number;
  reason: string;
  created_at: string;
  adjusted_by: string | null;
};
const PAGE_SIZE = 50;
export default function InventoryPage() {
  const [rows, setRows] = useState<Product[]>([]);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [selected, setSelected] = useState("");
  const [delta, setDelta] = useState("1");
  const [reason, setReason] = useState("");
  const [filter, setFilter] = useState("All");
  const [threshold, setThreshold] = useState(DEFAULT_LOW_STOCK_THRESHOLD);
  // Gate the first catalogue query until the saved threshold arrives, otherwise
  // a "Low stock" filter could briefly run against the default value.
  const [thresholdLoaded, setThresholdLoaded] = useState(!SUPABASE_CONFIGURED);
  const [page, setPage] = useState(0);
  const [historyReload, setHistoryReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const historyRequest = useRef(0);
  const loadProducts = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      setRows([]);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const db = getSupabaseBrowserClient();
      let request = db.from("products").select("id,name,slug,stock_quantity,price_ngn,active,image_url");
      if (filter === "Low stock") request = request.gt("stock_quantity", 0).lte("stock_quantity", threshold);
      else if (filter === "Out of stock") request = request.lte("stock_quantity", 0);
      const { data, error } = await request.order("name").range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
      if (error) {
        setRows([]);
        setError(`${safeError(error)} Check admin RLS setup.`);
      } else setRows((data || []) as Product[]);
    } catch (e) {
      setRows([]);
      setError(`${safeError(e)} Check admin RLS setup.`);
    } finally {
      setLoading(false);
    }
  }, [filter, page, threshold]);
  // Start from the saved Admin setting, then let the operator override it for
  // this session. The local control stays, but it no longer contradicts the
  // value stored under Settings.
  useEffect(() => {
    if (!SUPABASE_CONFIGURED) return;
    let active = true;
    void readLowStockThreshold(getSupabaseBrowserClient()).then((saved) => {
      if (!active) return;
      setThreshold(saved);
      setThresholdLoaded(true);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!thresholdLoaded) return;
    void loadProducts();
  }, [loadProducts, thresholdLoaded]);
  useEffect(() => {
    const request = ++historyRequest.current;
    if (!selected || !SUPABASE_CONFIGURED) {
      setHistory([]);
      setHistoryLoading(false);
      return;
    }
    let active = true;
    setHistory([]);
    setHistoryLoading(true);
    (async () => {
      try {
        const { data, error } = await getSupabaseBrowserClient()
          .from("nextvo_inventory_history")
          .select("id,previous_quantity,change_quantity,new_quantity,reason,created_at,adjusted_by")
          .eq("product_id", selected)
          .order("created_at", { ascending: false })
          .limit(10);
        if (!active || request !== historyRequest.current) return;
        if (error) {
          setHistory([]);
          setError(`Unable to load adjustment history: ${safeError(error)}`);
        } else setHistory((data || []) as HistoryRow[]);
      } catch (e) {
        if (active && request === historyRequest.current) {
          setHistory([]);
          setError(`Unable to load adjustment history: ${safeError(e)}`);
        }
      } finally {
        if (active && request === historyRequest.current) setHistoryLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [selected, historyReload]);
  const shown = useMemo(() => rows, [rows]);
  function changeFilter(value: string) {
    setFilter(value);
    setPage(0);
  }
  async function adjust(e: FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    const raw = delta.trim();
    const amount = Number(raw);
    if (
      !selected ||
      raw === "" ||
      !Number.isFinite(amount) ||
      !Number.isInteger(amount) ||
      amount === 0 ||
      !reason.trim()
    ) {
      setError("Choose a product, non-zero whole-number quantity change and reason.");
      return;
    }
    setBusy(true);
    try {
      const { data, error } = await getSupabaseBrowserClient().rpc("nextvo_admin_adjust_stock", {
        p_product_id: selected,
        p_delta: amount,
        p_reason: reason.trim(),
      });
      if (error) {
        setError(`Stock was not changed: ${safeError(error)}`);
      } else {
        let confirmed: number | undefined;
        if (typeof data === "number" && Number.isFinite(data)) confirmed = data;
        else if (typeof data === "string" && data.trim() !== "" && Number.isFinite(Number(data)))
          confirmed = Number(data);
        else if (
          data &&
          typeof data === "object" &&
          "new_quantity" in data &&
          Number.isFinite(Number((data as { new_quantity: unknown }).new_quantity))
        )
          confirmed = Number((data as { new_quantity: unknown }).new_quantity);
        if (confirmed === undefined) {
          setError("Stock adjustment returned no confirmed quantity; refresh the catalogue to verify the result.");
          setNotice("Adjustment request completed, but its confirmed quantity was unavailable.");
          setHistoryReload((n) => n + 1);
          void loadProducts();
        } else {
          setRows((current) => current.map((p) => (p.id === selected ? { ...p, stock_quantity: confirmed! } : p)));
          setNotice(`Stock adjusted successfully. New quantity: ${confirmed}.`);
          setReason("");
          setHistoryReload((n) => n + 1);
        }
      }
    } catch (err) {
      setError(`Stock was not changed: ${safeError(err)}`);
    } finally {
      setBusy(false);
    }
  }
  const selectedProduct = rows.find((p) => p.id === selected);
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">STOCK CONTROL</div>
          <h1>Inventory</h1>
          <p>Current quantities come from the shared products and variant records.</p>
        </div>
        <button className="button ghost" onClick={() => void loadProducts()} disabled={loading}>
          <RefreshCw size={15} />
          Refresh
        </button>
      </div>
      {error && (
        <div className="notice error" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="notice success" style={{ marginBottom: 14 }}>
          {notice}
        </div>
      )}
      <div className="toolbar">
        <div className="pill-row">
          {["All", "Low stock", "Out of stock"].map((f) => (
            <button className={`pill${filter === f ? " active" : ""}`} key={f} onClick={() => changeFilter(f)}>
              {f}
            </button>
          ))}
        </div>
        <label
          className="field"
          style={{ display: "flex", alignItems: "center", gap: 8, gridTemplateColumns: "auto auto" }}
        >
          <span className="tag">Low-stock threshold</span>
          <input
            className="input"
            type="number"
            min="1"
            max="1000"
            value={threshold}
            style={{ width: 80, height: 36 }}
            onChange={(e) => {
              setThreshold(Math.max(1, Number(e.target.value) || 1));
              setPage(0);
            }}
          />
        </label>
      </div>
      <div className="two-col">
        <section className="card">
          <div className="section-title">
            <h2>Catalogue stock</h2>
            <span className="tag">{shown.length} items · 50 per page</span>
          </div>
          {shown.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Price</th>
                    <th>Stock</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((p) => (
                    <tr
                      key={p.id}
                      onClick={() => setSelected(p.id)}
                      style={{ cursor: "pointer", outline: selected === p.id ? "1px solid #467bff" : "none" }}
                    >
                      <td data-label="Product">
                        <div className="product-cell">
                          {p.image_url ? (
                            <img className="product-thumb" src={p.image_url} alt="" />
                          ) : (
                            <div className="product-thumb empty">
                              <Boxes size={16} />
                            </div>
                          )}
                          <div>
                            <b>{p.name}</b>
                            <div className="tag">{p.slug}</div>
                          </div>
                        </div>
                      </td>
                      <td data-label="Price">{formatMoney(p.price_ngn)}</td>
                      <td data-label="Quantity">
                        <b>{p.stock_quantity}</b>
                      </td>
                      <td data-label="State">
                        <span
                          className={`status-badge ${p.stock_quantity <= 0 ? "red" : p.stock_quantity <= threshold ? "amber" : "green"}`}
                        >
                          {p.stock_quantity <= 0
                            ? "Out of stock"
                            : p.stock_quantity <= threshold
                              ? "Low stock"
                              : "In stock"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <Boxes size={20} />
              </div>
              <strong>{loading ? "Loading stock…" : "No inventory rows available"}</strong>
              <p>Only actual products are listed.</p>
            </div>
          )}
          {(page > 0 || rows.length === PAGE_SIZE) && (
            <div className="section-title" style={{ marginTop: 14 }}>
              <button
                className="button small ghost"
                disabled={page === 0 || loading}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                Previous
              </button>
              <span className="tag">Page {page + 1}</span>
              <button
                className="button small ghost"
                disabled={rows.length < PAGE_SIZE || loading}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          )}
        </section>
        <aside className="stack">
          <section className="card">
            <div className="section-title">
              <h2>Adjust stock</h2>
              <span className="status-badge">Audited</span>
            </div>
            {selectedProduct ? (
              <>
                <div className="product-cell" style={{ marginBottom: 16 }}>
                  {selectedProduct.image_url ? (
                    <img className="product-thumb" src={selectedProduct.image_url} alt="" />
                  ) : (
                    <div className="product-thumb empty">
                      <Boxes size={17} />
                    </div>
                  )}
                  <div>
                    <b>{selectedProduct.name}</b>
                    <div className="tag">Current stock: {selectedProduct.stock_quantity}</div>
                  </div>
                </div>
                <form className="stack" onSubmit={adjust}>
                  <div className="field">
                    <label>Quantity change (+ or −)</label>
                    <input
                      className="input"
                      type="number"
                      step="1"
                      value={delta}
                      onChange={(e) => setDelta(e.target.value)}
                    />
                    <span className="field-note">The resulting stock cannot be negative.</span>
                  </div>
                  <div className="field">
                    <label>Reason</label>
                    <select className="select" value={reason} onChange={(e) => setReason(e.target.value)}>
                      <option value="">Choose a reason</option>
                      {[
                        "Restock",
                        "Manual correction",
                        "Damaged stock",
                        "Returned item",
                        "Supplier adjustment",
                        "Other",
                      ].map((x) => (
                        <option key={x}>{x}</option>
                      ))}
                    </select>
                  </div>
                  {reason === "Other" && (
                    <div className="field">
                      <label>Describe adjustment</label>
                      <input className="input" onChange={(e) => setReason(e.target.value)} placeholder="Reason" />
                    </div>
                  )}
                  <button className="button primary" disabled={busy}>
                    {delta.startsWith("-") ? <TrendingDown size={15} /> : <TrendingUp size={15} />}{" "}
                    {busy ? "Recording…" : "Apply adjustment"}
                  </button>
                </form>
              </>
            ) : (
              <div className="empty-state" style={{ minHeight: 125 }}>
                <div className="empty-icon">
                  <Boxes size={18} />
                </div>
                <strong>Select a product</strong>
                <p>Choose a row to record an audited stock change.</p>
              </div>
            )}
          </section>
          <section className="card">
            <div className="section-title">
              <h2>Adjustment history</h2>
              <History size={17} color="#7f91ae" />
            </div>
            {historyLoading ? (
              <div className="empty-state" style={{ minHeight: 100 }}>
                <p>Loading adjustment history…</p>
              </div>
            ) : history.length ? (
              history.map((h) => (
                <div className="stat-line" key={h.id}>
                  <span>
                    {new Date(h.created_at).toLocaleString()}
                    <br />
                    <small className="tag">{h.reason}</small>
                  </span>
                  <b style={{ color: h.change_quantity > 0 ? "#77d7a5" : "#ff9bab" }}>
                    {h.change_quantity > 0 ? "+" : ""}
                    {h.change_quantity} → {h.new_quantity}
                  </b>
                </div>
              ))
            ) : (
              <div className="empty-state" style={{ minHeight: 100 }}>
                <p>
                  {selected
                    ? "No stock adjustments recorded for this product yet."
                    : "Select a product to view adjustment history."}
                </p>
              </div>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}
