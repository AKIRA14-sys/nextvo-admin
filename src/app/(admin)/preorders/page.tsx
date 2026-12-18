"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, PackageSearch, RefreshCw, Search, Truck } from "lucide-react";
import {
  DEFAULT_PREORDER_THRESHOLD,
  PREORDER_PRODUCT_FILTERS,
  PREORDER_PRODUCT_SORTS,
  type PreorderProductFilter,
  type PreorderProductSort,
} from "@/lib/preorder";

/**
 * Pre-order product management.
 *
 * Every figure on this screen comes from Supabase: the economics view supplies price and
 * the Admin-only costs, and `nextvo_preorder_product_counts` supplies the real pre-order
 * counts. Nothing is estimated locally, and an unavailable value is rendered as "—",
 * never as zero.
 *
 * The conversion action is deliberately gated: reaching the sales threshold does not
 * mean stock exists, so it demands an explicit physical-arrival confirmation and the
 * actual quantity before the product becomes In-Stock.
 */

type PreordersResponse = {
  ok: boolean;
  error?: string;
  threshold: number;
  filter: PreorderProductFilter;
  sort: PreorderProductSort;
  page: number;
  page_size: number;
  total: number;
  products: ProductRow[];
};

type ProductRow = {
  product_id: string;
  name: string;
  active: boolean;
  fulfilment_type: string;
  is_preorder: boolean;
  preorder_enabled: boolean;
  preorder_delivery_min_days: number;
  preorder_delivery_max_days: number;
  preorder_message: string;
  selling_price_ngn: number | null;
  stock_quantity: number;
  supplier_cost_ngn: number | null;
  supplier_shipping_cost_ngn: number | null;
  total_supplier_cost_ngn: number | null;
  estimated_profit_ngn: number | null;
  confirmed_paid_preorders: number;
  threshold_state: "reached" | "approaching" | "none";
  preorders: { confirmed_paid_preorders: number; awaiting_payment: number; stopped: number; delivered: number } | null;
};

const FILTER_LABELS: Record<PreorderProductFilter, string> = {
  all: "All products",
  preorder: "All Pre-Order Products",
  active_preorder: "Active Pre-Order Products",
  disabled_preorder: "Disabled Pre-Order Products",
  in_stock: "In-Stock Products",
  approaching: "Approaching threshold",
};

const SORT_LABELS: Record<PreorderProductSort, string> = {
  name: "Name (A–Z)",
  profit: "Estimated profit (high → low)",
  price: "Selling price (high → low)",
  preorders: "Pre-order count (high → low)",
  updated: "Recently updated",
};

const PAGE_SIZE = 25;

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `₦${value.toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

export default function PreordersPage() {
  const [rows, setRows] = useState<ProductRow[]>([]);
  const [total, setTotal] = useState(0);
  const [threshold, setThreshold] = useState(DEFAULT_PREORDER_THRESHOLD);
  const [thresholdDraft, setThresholdDraft] = useState(String(DEFAULT_PREORDER_THRESHOLD));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState<PreorderProductFilter>("all");
  const [sort, setSort] = useState<PreorderProductSort>("name");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(0);
  const [thresholdBusy, setThresholdBusy] = useState(false);
  const [switchBusy, setSwitchBusy] = useState("");
  const [converting, setConverting] = useState<ProductRow | null>(null);
  const [conversionStock, setConversionStock] = useState("");
  const [conversionConfirmed, setConversionConfirmed] = useState(false);
  const [conversionBusy, setConversionBusy] = useState(false);
  const [conversionError, setConversionError] = useState("");
  const requestId = useRef(0);

  // Debounce the search so typing does not fire a request per keystroke.
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  // A new filter or search restarts at page one; pages are 0-based in state, 1-based in
  // the API, so the conversion happens at the boundary only.
  useEffect(() => {
    setPage(0);
  }, [filter, sort, debouncedSearch]);

  const load = useCallback(async () => {
    const id = (requestId.current += 1);
    setLoading(true);
    try {
      const params = new URLSearchParams({
        filter,
        sort,
        page: String(page + 1),
        page_size: String(PAGE_SIZE),
      });
      if (debouncedSearch) params.set("search", debouncedSearch);
      const response = await fetch(`/api/preorders?${params.toString()}`, { headers: { accept: "application/json" } });
      const payload = (await response.json().catch(() => null)) as PreordersResponse | null;
      if (id !== requestId.current) return;
      if (!response.ok || !payload?.ok) {
        setError(payload?.error || `Could not load pre-order products (${response.status}).`);
        setRows([]);
        return;
      }
      setError("");
      setRows(payload.products);
      setTotal(payload.total);
      setThreshold(payload.threshold);
      setThresholdDraft(String(payload.threshold));
    } catch {
      if (id === requestId.current) setError("The pre-order list could not be loaded. Check the connection and retry.");
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [filter, sort, debouncedSearch, page]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveThreshold() {
    const value = Number(thresholdDraft);
    if (!Number.isInteger(value) || value < 1 || value > 1000) {
      setError("The sales threshold must be a whole number between 1 and 1000.");
      return;
    }
    setThresholdBusy(true);
    setError("");
    try {
      const response = await fetch("/api/preorders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set_threshold", threshold: value }),
      });
      const payload = (await response.json().catch(() => null)) as { ok: boolean; error?: string; threshold?: number };
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || "The threshold could not be saved.");
      setThreshold(payload.threshold ?? value);
      setThresholdDraft(String(payload.threshold ?? value));
      setNotice(`Pre-order sales threshold saved: ${payload.threshold ?? value}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The threshold could not be saved.");
    } finally {
      setThresholdBusy(false);
    }
  }

  async function toggleAccepting(product: ProductRow, next: boolean) {
    setSwitchBusy(product.product_id);
    setError("");
    try {
      const response = await fetch("/api/preorders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "toggle_accepting", product_id: product.product_id, preorder_enabled: next }),
      });
      const payload = (await response.json().catch(() => null)) as { ok: boolean; error?: string };
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || "The switch could not be changed.");
      setNotice(
        next ? `“${product.name}” is accepting pre-orders again.` : `“${product.name}” is paused for new pre-orders.`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The switch could not be changed.");
    } finally {
      setSwitchBusy("");
    }
  }

  async function confirmConversion() {
    if (!converting) return;
    setConversionBusy(true);
    setConversionError("");
    try {
      const response = await fetch("/api/preorders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "convert_to_stock",
          product_id: converting.product_id,
          stock_quantity: Number(conversionStock),
          confirm_physical_arrival: conversionConfirmed,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok: boolean;
        error?: string;
        product?: { stock_quantity?: number; previous_stock_quantity?: number };
      };
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || "The product could not be converted.");
      setNotice(
        `“${converting.name}” is now In-Stock with ${payload.product?.stock_quantity ?? conversionStock} units recorded in inventory history. Orders already placed keep their pre-order fulfilment.`,
      );
      setConverting(null);
      setConversionStock("");
      setConversionConfirmed(false);
      await load();
    } catch (cause) {
      setConversionError(cause instanceof Error ? cause.message : "The product could not be converted.");
    } finally {
      setConversionBusy(false);
    }
  }

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const reachedCount = rows.filter((row) => row.threshold_state === "reached").length;

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">PRE-ORDER MANAGEMENT</div>
          <h1>Pre-Orders</h1>
          <p>
            Products fulfilled from overseas, their Admin-only supplier costs and estimated gross profit, and how many
            paid pre-orders each has against the sales threshold.
          </p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
          <Link className="button" href="/preorders/orders">
            <Truck size={15} /> Pre-Order Orders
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

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="section-title">
          <h2>Pre-order sales threshold</h2>
          <span className="tag">Default {DEFAULT_PREORDER_THRESHOLD} paid pre-orders</span>
        </div>
        <p className="helper">
          Reaching the threshold notifies you and Zenitsu and offers the conversion action. It never claims that
          physical stock exists — an administrator must confirm arrival and enter the real quantity.
        </p>
        <div className="actions" style={{ gap: 10 }}>
          <div className="field" style={{ maxWidth: 180 }}>
            <label>Successful paid pre-orders</label>
            <input
              className="input"
              inputMode="numeric"
              value={thresholdDraft}
              onChange={(event) => setThresholdDraft(event.target.value)}
            />
          </div>
          <button
            className="button"
            disabled={thresholdBusy}
            onClick={() => void saveThreshold()}
            style={{ marginTop: 22 }}
          >
            {thresholdBusy ? "Saving…" : "Save threshold"}
          </button>
          <span className="field-note" style={{ alignSelf: "flex-end", paddingBottom: 6 }}>
            {reachedCount > 0
              ? `${reachedCount} product${reachedCount === 1 ? "" : "s"} on this page ${reachedCount === 1 ? "has" : "have"} reached it.`
              : `No product on this page has reached ${threshold} paid pre-orders yet.`}
          </span>
        </div>
      </div>

      <div className="toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            className="input"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search products…"
          />
        </div>
        <div className="pill-row">
          {PREORDER_PRODUCT_FILTERS.map((value) => (
            <button
              key={value}
              className={`pill${filter === value ? " active" : ""}`}
              onClick={() => setFilter(value)}
              type="button"
            >
              {FILTER_LABELS[value]}
            </button>
          ))}
        </div>
        <div className="field" style={{ minWidth: 230 }}>
          <label>Sort by</label>
          <select
            className="input"
            value={sort}
            onChange={(event) => setSort(event.target.value as PreorderProductSort)}
          >
            {PREORDER_PRODUCT_SORTS.map((value) => (
              <option key={value} value={value}>
                {SORT_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="card" style={{ padding: 12 }}>
        <div className="section-title" style={{ padding: "4px 6px 7px" }}>
          <h2>{loading ? "Loading products…" : `${total} product${total === 1 ? "" : "s"}`}</h2>
          <span className="tag">
            Page {page + 1} of {pageCount} · supplier cost and profit are Admin-only
          </span>
        </div>

        {rows.length === 0 && !loading && !error ? (
          <p className="helper" style={{ padding: "8px 6px" }}>
            {filter === "in_stock"
              ? "No in-stock products matched."
              : "No products matched this filter. Products become pre-orders from the product editor’s Pre-order panel."}
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Mode</th>
                  <th>Delivery window</th>
                  <th>Selling price</th>
                  <th>Supplier cost</th>
                  <th>Total cost</th>
                  <th>Est. gross profit</th>
                  <th>Pre-orders</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.product_id}>
                    <td>
                      <Link href={`/products/${row.product_id}`} style={{ fontWeight: 600 }}>
                        {row.name}
                      </Link>
                      <br />
                      <span className="tag">
                        {row.active ? "Published" : "Unpublished"} · stock {row.stock_quantity}
                      </span>
                    </td>
                    <td>
                      <span className={row.is_preorder ? "status-badge amber" : "status-badge"}>
                        {row.is_preorder ? "Pre-order" : "In stock"}
                      </span>
                      {row.is_preorder && !row.preorder_enabled && (
                        <>
                          {" "}
                          <span className="status-badge red">Paused</span>
                        </>
                      )}
                    </td>
                    <td>
                      {row.is_preorder
                        ? `${row.preorder_delivery_min_days}–${row.preorder_delivery_max_days} days`
                        : "—"}
                    </td>
                    <td>{money(row.selling_price_ngn)}</td>
                    <td>{money(row.total_supplier_cost_ngn === null ? null : row.supplier_cost_ngn)}</td>
                    <td>{money(row.total_supplier_cost_ngn)}</td>
                    <td>
                      {money(row.estimated_profit_ngn)}
                      {row.estimated_profit_ngn !== null && row.selling_price_ngn !== null && (
                        <span className="tag"> estimated</span>
                      )}
                    </td>
                    <td>
                      {row.is_preorder ? (
                        <>
                          <b>{row.confirmed_paid_preorders}</b> / {threshold}
                          {row.threshold_state === "reached" && (
                            <>
                              {" "}
                              <span className="status-badge green">Reached</span>
                            </>
                          )}
                          {row.threshold_state === "approaching" && (
                            <>
                              {" "}
                              <span className="status-badge amber">Approaching</span>
                            </>
                          )}
                          {row.preorders && row.preorders.stopped > 0 && (
                            <div className="tag">{row.preorders.stopped} cancelled/refunded, not counted</div>
                          )}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      <div className="actions" style={{ gap: 6 }}>
                        {row.is_preorder && (
                          <button
                            type="button"
                            className="button small ghost"
                            disabled={switchBusy === row.product_id}
                            onClick={() => void toggleAccepting(row, !row.preorder_enabled)}
                          >
                            {switchBusy === row.product_id ? "…" : row.preorder_enabled ? "Pause" : "Resume"}
                          </button>
                        )}
                        {row.is_preorder && row.threshold_state === "reached" && (
                          <button
                            type="button"
                            className="button small"
                            onClick={() => {
                              setConverting(row);
                              setConversionStock("");
                              setConversionConfirmed(false);
                              setConversionError("");
                            }}
                          >
                            Convert to In-Stock
                          </button>
                        )}
                        <Link className="button small ghost" href={`/products/${row.product_id}`}>
                          Edit
                        </Link>
                      </div>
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

      {converting && (
        <div className="card" style={{ marginTop: 16, border: "1px solid var(--border, #e5e5e5)" }}>
          <div className="section-title">
            <h2>Convert “{converting.name}” to In-Stock</h2>
            <span className="status-badge amber">Requires confirmation</span>
          </div>
          <p className="helper">
            Reaching {threshold} paid pre-orders does not mean the units have arrived. Confirm that the physical stock
            is in hand and enter the actual quantity: that number is written to inventory history and becomes the
            product’s stock. Orders already placed keep their pre-order fulfilment and are not changed.
          </p>
          {conversionError && (
            <div className="notice error" role="alert">
              <AlertTriangle size={16} /> {conversionError}
            </div>
          )}
          <label className="checkbox" style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={conversionConfirmed}
              onChange={(event) => setConversionConfirmed(event.target.checked)}
              style={{ width: 18, height: 18 }}
            />
            I confirm the physical stock has arrived and is in hand.
          </label>
          <div className="form-grid">
            <div className="field">
              <label>Actual stock quantity received</label>
              <input
                className="input"
                inputMode="numeric"
                value={conversionStock}
                onChange={(event) => setConversionStock(event.target.value)}
                placeholder="e.g. 12"
              />
            </div>
          </div>
          <div className="actions">
            <button
              type="button"
              className="button primary"
              disabled={conversionBusy || !conversionConfirmed || conversionStock.trim() === ""}
              onClick={() => void confirmConversion()}
            >
              <PackageSearch size={15} /> {conversionBusy ? "Converting…" : "Confirm and convert"}
            </button>
            <button
              type="button"
              className="button ghost"
              disabled={conversionBusy}
              onClick={() => setConverting(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </>
  );
}
