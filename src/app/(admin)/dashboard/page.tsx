"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AlertTriangle, ArrowUpRight, Boxes, CircleDollarSign, Package, Plus, RefreshCw, Users } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";
import { createRefreshQueue } from "@/lib/refresh-queue";
import { readLowStockThreshold } from "@/lib/store-settings";
import type { OrderRow } from "@/types/database";
import { RecentSignupsCard } from "@/components/RecentSignupsCard";

type Order = OrderRow;
type DailyRevenue = { revenue_date: string; revenue_ngn: number | string };
/**
 * Calendar arithmetic in the store's timezone.
 *
 * These used the browser's local timezone. In Lagos that happens to agree; opened from
 * anywhere else — a laptop in London during a trip, a phone set to UTC — "today" shifted
 * by an hour and the dashboard's day boundaries stopped matching the books. Every helper
 * below works from the Lagos date string and converts back to an instant explicitly.
 */
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/** The Lagos calendar date (YYYY-MM-DD) for an instant. */
function lagosDateString(date: Date): string {
  const shifted = new Date(date.getTime() + LAGOS_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

/** Midnight at the start of a Lagos date string, as an instant. */
function lagosMidnight(dateString: string): Date {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) - LAGOS_OFFSET_MS);
}

/** Adds whole days to a Lagos date string, correctly across month and year ends. */
function addDaysToDateString(dateString: string, days: number): string {
  const [year, month, day] = dateString.split("-").map(Number);
  return lagosDateString(new Date(Date.UTC(year, month - 1, day + days, 12)));
}

/** The value shown in a <input type="date">, in Lagos. */
function dateFieldValue(date: Date) {
  return lagosDateString(date);
}

function rangeBounds(range: string, from: string, to: string) {
  const now = new Date();
  const today = lagosDateString(now);
  let start: Date;
  let end: Date;
  if (range === "Today") {
    start = lagosMidnight(today);
    end = now;
  } else if (range === "7 days" || range === "30 days") {
    start = lagosMidnight(addDaysToDateString(today, range === "7 days" ? -6 : -29));
    end = now;
  } else if (range === "This month") {
    start = lagosMidnight(`${today.slice(0, 7)}-01`);
    end = now;
  } else if (range === "Last month") {
    const thisMonth = lagosMidnight(`${today.slice(0, 7)}-01`);
    const previousMonthString = lagosDateString(new Date(thisMonth.getTime() - 24 * 60 * 60 * 1000)).slice(0, 7);
    start = lagosMidnight(`${previousMonthString}-01`);
    end = thisMonth;
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw new Error("Choose a valid custom date range.");
    }
    start = lagosMidnight(from);
    end = lagosMidnight(addDaysToDateString(to, 1));
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) {
      throw new Error("Choose a valid custom date range.");
    }
  }
  return { start, end };
}
type Product = {
  id: string;
  name: string;
  active: boolean;
  stock_quantity: number;
  price_ngn: number;
  created_at: string;
  image_url: string | null;
};
type Metrics = {
  products: number | null;
  active: number | null;
  drafts: number | null;
  categories: number | null;
  customers: number | null;
  orders: number | null;
  pending: number | null;
  completed: number | null;
  lowStock: number | null;
  outStock: number | null;
  revenue: number | null;
};
const empty: Metrics = {
  products: null,
  active: null,
  drafts: null,
  categories: null,
  customers: null,
  orders: null,
  pending: null,
  completed: null,
  lowStock: null,
  outStock: null,
  revenue: null,
};

export default function DashboardPage() {
  const [range, setRange] = useState("7 days");
  const [customStart, setCustomStart] = useState(() => dateFieldValue(new Date(Date.now() - 6 * 86400000)));
  const [customEnd, setCustomEnd] = useState(() => dateFieldValue(new Date()));
  const [metrics, setMetrics] = useState(empty);
  const [trend, setTrend] = useState<{ date: string; revenue: number }[]>([]);
  const [recent, setRecent] = useState<Product[]>([]);
  const [recentOrders, setRecentOrders] = useState<Order[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const loadId = useRef(0);
  const load = useCallback(async () => {
    const requestId = ++loadId.current;
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    const supabase = getSupabaseBrowserClient();
    try {
      const { start, end } = rangeBounds(range, customStart, customEnd);
      // The Admin settings threshold is the single source of truth for "low
      // stock"; the dashboard used to hardcode 5 and ignore the saved setting.
      const lowStockThreshold = await readLowStockThreshold(supabase);
      const [
        prod,
        active,
        cats,
        customers,
        orders,
        orderTotal,
        pendingOrders,
        completedOrders,
        verifiedRevenue,
        verifiedByDay,
        low,
        drafts,
        outStock,
      ] = await Promise.all([
        supabase.from("products").select("id", { count: "exact", head: true }),
        supabase.from("products").select("id", { count: "exact", head: true }).eq("active", true),
        supabase.from("categories").select("id", { count: "exact", head: true }),
        supabase.rpc("nextvo_admin_customer_count"),
        supabase
          .from("orders")
          .select("id,status,payment_status,total_amount_ngn,created_at,customer_name,customer_email")
          .order("created_at", { ascending: false })
          .limit(5),
        supabase.from("orders").select("id", { count: "exact", head: true }),
        supabase
          .from("orders")
          .select("id", { count: "exact", head: true })
          .in("status", ["awaiting_payment", "pending"]),
        supabase.from("orders").select("id", { count: "exact", head: true }).eq("status", "delivered"),
        supabase.rpc("nextvo_admin_verified_revenue", { p_start: start.toISOString(), p_end: end.toISOString() }),
        supabase.rpc("nextvo_admin_verified_revenue_by_day", {
          p_start: start.toISOString(),
          p_end: end.toISOString(),
        }),
        supabase
          .from("products")
          .select("id", { count: "exact", head: true })
          .gt("stock_quantity", 0)
          .lte("stock_quantity", lowStockThreshold),
        supabase
          .from("nextvo_admin_product_details")
          .select("product_id", { count: "exact", head: true })
          .eq("status", "draft"),
        supabase.from("products").select("id", { count: "exact", head: true }).eq("stock_quantity", 0),
      ]);
      if (requestId !== loadId.current) return;
      const failures = [
        prod.error,
        active.error,
        cats.error,
        orders.error,
        orderTotal.error,
        pendingOrders.error,
        completedOrders.error,
        verifiedRevenue.error,
        verifiedByDay.error,
      ].filter(Boolean);
      if (failures.length) throw failures[0];
      // Buckets are keyed by the Lagos date the database grouped on, then labelled for
      // display. Parsing a bare date with `new Date(...)` treats it as UTC midnight and
      // can render as the day before once the browser applies its own offset.
      const dailyRows = (verifiedByDay.data || []) as DailyRevenue[];
      const firstDay = lagosDateString(start);
      const lastDay = lagosDateString(new Date(end.getTime() - 1));
      const chartDays = Math.min(
        90,
        Math.max(1, Math.round((lagosMidnight(lastDay).getTime() - lagosMidnight(firstDay).getTime()) / 86400000) + 1),
      );
      const label = (dateString: string) => {
        const [year, month, day] = dateString.split("-").map(Number);
        return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-GB", {
          day: "2-digit",
          month: "short",
          timeZone: "UTC",
        });
      };
      const buckets = new Map<string, number>();
      for (let i = 0; i < chartDays; i += 1) {
        buckets.set(label(addDaysToDateString(firstDay, i)), 0);
      }
      dailyRows.forEach((o) => {
        const dateString = String(o.revenue_date).slice(0, 10);
        const bucketLabel = label(dateString);
        if (buckets.has(bucketLabel)) buckets.set(bucketLabel, Number(o.revenue_ngn || 0));
      });
      setTrend(Array.from(buckets, ([date, revenue]) => ({ date, revenue })));
      setMetrics({
        products: prod.count ?? null,
        active: active.count ?? null,
        drafts: drafts.error ? null : (drafts.count ?? 0),
        categories: cats.count ?? null,
        customers: customers.error ? null : Number(customers.data || 0),
        orders: orderTotal.count ?? null,
        pending: pendingOrders.count ?? null,
        completed: completedOrders.count ?? null,
        lowStock: low.error ? null : (low.count ?? 0),
        outStock: outStock.error ? null : (outStock.count ?? 0),
        revenue: verifiedRevenue.error ? null : Number(verifiedRevenue.data || 0),
      });
      setRecentOrders((orders.data || []) as Order[]);
      const { data: latest, error: latestError } = await supabase
        .from("products")
        .select("id,name,active,stock_quantity,price_ngn,created_at,image_url")
        .order("created_at", { ascending: false })
        .limit(4);
      if (requestId === loadId.current && !latestError) setRecent((latest || []) as Product[]);
    } catch (e) {
      if (requestId === loadId.current) setError(safeError(e));
    } finally {
      if (requestId === loadId.current) setLoading(false);
    }
  }, [range, customStart, customEnd]);
  const refresh = useMemo(() => createRefreshQueue(load), [load]);
  useEffect(() => {
    refresh.activate();
    void refresh.run();
    const requestCounter = loadId;
    if (!SUPABASE_CONFIGURED) return () => refresh.dispose();
    const client = getSupabaseBrowserClient();
    const schedule = () => {
      if (document.visibilityState === "visible") refresh.schedule();
    };
    const channel = client
      .channel("admin-dashboard-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "products" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "categories" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "nextvo_admin_product_details" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "nextvo_verified_payments" }, schedule)
      .subscribe();
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      refresh.dispose();
      ++requestCounter.current;
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
      void client.removeChannel(channel);
    };
  }, [refresh]);
  const metricCards = useMemo(
    () => [
      { label: "Catalogue products", value: metrics.products, note: "All real product rows", icon: Package, color: "" },
      {
        label: "Published products",
        value: metrics.active,
        note: "Visible in the public catalogue",
        icon: Package,
        color: "purple",
      },
      { label: "Draft products", value: metrics.drafts, note: "Not yet published", icon: Package, color: "amber" },
      {
        label: "Customer accounts",
        value: metrics.customers,
        note: "Authorized profile count",
        icon: Users,
        color: "green",
      },
      {
        label: "Categories",
        value: metrics.categories,
        note: "From the shared catalogue",
        icon: Boxes,
        color: "purple",
      },
      { label: "Total orders", value: metrics.orders, note: "Exact database count", icon: CircleDollarSign, color: "" },
      {
        label: "Pending orders",
        value: metrics.pending,
        note: "Awaiting payment / pending",
        icon: CircleDollarSign,
        color: "amber",
      },
      {
        label: "Delivered orders",
        value: metrics.completed,
        note: "Completed fulfilment",
        icon: CircleDollarSign,
        color: "green",
      },
      {
        label: "Paid revenue",
        value: metrics.revenue === null ? null : formatMoney(metrics.revenue),
        note: "Trusted webhook ledger only · NGN",
        icon: CircleDollarSign,
        color: "green",
      },
      {
        label: "Low stock",
        value: metrics.lowStock,
        note: "Quantity from 1 to 5",
        icon: AlertTriangle,
        color: "amber",
      },
      {
        label: "Out of stock",
        value: metrics.outStock,
        note: "Quantity equals zero",
        icon: AlertTriangle,
        color: "red",
      },
    ],
    [metrics],
  );
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">STORE OVERVIEW</div>
          <h1>Good {new Date().getHours() < 12 ? "morning" : new Date().getHours() < 18 ? "afternoon" : "evening"}</h1>
          <p>Here’s what’s happening with your store today.</p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void refresh.run()} disabled={loading}>
            <RefreshCw size={15} />
            Refresh
          </button>
          <Link className="button primary" href="/products/new">
            <Plus size={16} />
            Add product
          </Link>
        </div>
      </div>
      {!SUPABASE_CONFIGURED && (
        <div className="notice warn" style={{ marginBottom: 17 }}>
          <CircleDollarSign size={17} />
          <div>
            <b>Live store data is not connected.</b> Add the Supabase URL and public key in Vercel; no sample metrics
            are shown.
          </div>
        </div>
      )}
      {error && (
        <div className="notice error" style={{ marginBottom: 17 }}>
          <CircleDollarSign size={17} />
          <div>
            <b>Couldn’t load store data.</b> {error} Check that the admin SQL setup was applied.
          </div>
        </div>
      )}
      <div className="grid metrics">
        {metricCards.map((item) => {
          const Icon = item.icon;
          return (
            <div key={item.label} className={`card metric-card ${item.color}`}>
              <div className="metric-top">
                <span>{item.label}</span>
                <span className="metric-icon">
                  <Icon size={17} />
                </span>
              </div>
              <div className="metric-value">{loading ? "…" : item.value === null ? "—" : item.value}</div>
              <div className="metric-note">{item.note}</div>
            </div>
          );
        })}
      </div>
      <RecentSignupsCard />
      <div className="two-col">
        <section className="card chart-card">
          <div className="section-title">
            <div>
              <h2>Verified revenue</h2>
              <small>Verified paid orders only</small>
            </div>
            <div className="actions">
              <select
                className="select"
                style={{ width: 135, height: 35, padding: "0 9px", fontSize: 11 }}
                value={range}
                onChange={(e) => setRange(e.target.value)}
              >
                {["Today", "7 days", "30 days", "This month", "Last month", "Custom range"].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
              {range === "Custom range" && (
                <>
                  <input
                    aria-label="Start date"
                    className="input"
                    type="date"
                    style={{ width: 145, height: 35 }}
                    value={customStart}
                    onChange={(e) => setCustomStart(e.target.value)}
                  />
                  <input
                    aria-label="End date"
                    className="input"
                    type="date"
                    style={{ width: 145, height: 35 }}
                    value={customEnd}
                    onChange={(e) => setCustomEnd(e.target.value)}
                  />
                </>
              )}
            </div>
          </div>
          {trend.some((i) => i.revenue > 0) ? (
            <div className="chart-holder">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={trend}>
                  <defs>
                    <linearGradient id="revenueFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#4b7dff" stopOpacity={0.35} />
                      <stop offset="95%" stopColor="#4b7dff" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="#273246" vertical={false} />
                  <XAxis dataKey="date" stroke="#697892" tickLine={false} axisLine={false} fontSize={10} />
                  <YAxis
                    stroke="#697892"
                    tickLine={false}
                    axisLine={false}
                    fontSize={10}
                    tickFormatter={(v) => `₦${Number(v).toLocaleString("en-NG")}`}
                  />
                  <Tooltip
                    contentStyle={{
                      background: "#111722",
                      border: "1px solid #34415a",
                      borderRadius: 12,
                      color: "#f2f5fb",
                    }}
                    formatter={(v) => [formatMoney(Number(v)), "Paid revenue"]}
                  />
                  <Area dataKey="revenue" type="monotone" stroke="#6393ff" strokeWidth={2.5} fill="url(#revenueFill)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <CircleDollarSign size={20} />
              </div>
              <strong>{loading ? "Loading verified sales…" : "No verified sales data yet"}</strong>
              <p>No verified paid orders were found in this date range.</p>
            </div>
          )}
        </section>
        <section className="card">
          <div className="section-title">
            <h2>Store pulse</h2>
            <Link href="/analytics" className="tag">
              Analytics <ArrowUpRight size={12} style={{ verticalAlign: "middle" }} />
            </Link>
          </div>
          <div className="stat-line">
            <span>Pending orders</span>
            <b>{loading ? "…" : (metrics.pending ?? "—")}</b>
          </div>
          <div className="stat-line">
            <span>Delivered orders</span>
            <b>{loading ? "…" : (metrics.completed ?? "—")}</b>
          </div>
          <div className="stat-line">
            <span>Low stock (1–5)</span>
            <b>{loading ? "…" : (metrics.lowStock ?? "—")}</b>
          </div>
          <div className="stat-line">
            <span>Out of stock</span>
            <b>{loading ? "…" : (metrics.outStock ?? "—")}</b>
          </div>
          <div className="stat-line">
            <span>Estimated profit</span>
            <b>—</b>
          </div>
          <p className="helper" style={{ marginTop: 14 }}>
            Profit is estimated only when real supplier-cost data is saved. Payment success is never inferred from
            browser actions.
          </p>
          <div className="actions" style={{ marginTop: 17 }}>
            <Link href="/inventory" className="button small">
              Review inventory
            </Link>
            <Link href="/orders" className="button small">
              View orders
            </Link>
          </div>
        </section>
      </div>
      <section className="card" style={{ marginTop: 18 }}>
        <div className="section-title">
          <h2>Recent orders</h2>
          <Link className="button small ghost" href="/orders">
            All orders <ArrowUpRight size={13} />
          </Link>
        </div>
        {recentOrders.length ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Total</th>
                  <th>Fulfilment</th>
                  <th>Stored payment field</th>
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((order) => (
                  <tr key={order.id}>
                    <td data-label="Order">#{order.id.slice(0, 8).toUpperCase()}</td>
                    <td data-label="Customer">{order.customer_name || order.customer_email || "Customer"}</td>
                    <td data-label="Total" className="money">
                      {formatMoney(order.total_amount_ngn)}
                    </td>
                    <td data-label="Fulfilment">
                      <span className="status-badge">{order.status}</span>
                    </td>
                    <td data-label="Payment">
                      <span className="status-badge amber">{order.payment_status} · unverified</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-state">
            <strong>{loading ? "Loading recent orders…" : "No order records available"}</strong>
            <p>
              Orders appear from real database rows. A legacy payment status is not payment verification. Checkout is
              disabled in the storefront.
            </p>
          </div>
        )}
      </section>
      <section className="card" style={{ marginTop: 18 }}>
        <div className="section-title">
          <h2>Recently added products</h2>
          <Link className="button small ghost" href="/products">
            All products <ArrowUpRight size={13} />
          </Link>
        </div>
        {recent.length ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Price</th>
                  <th>Stock</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((product) => (
                  <tr key={product.id}>
                    <td data-label="Product">
                      <div className="product-cell">
                        {product.image_url ? (
                          <img className="product-thumb" src={product.image_url} alt="" />
                        ) : (
                          <div className="product-thumb empty">
                            <Package size={18} />
                          </div>
                        )}
                        <b>{product.name}</b>
                      </div>
                    </td>
                    <td data-label="Price" className="money">
                      {formatMoney(product.price_ngn)}
                    </td>
                    <td data-label="Stock">{product.stock_quantity ?? 0}</td>
                    <td data-label="Status">
                      <span className={`status-badge ${product.active ? "green" : "amber"}`}>
                        {product.active ? "Published" : "Not public"}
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
              <Package size={20} />
            </div>
            <strong>{loading ? "Loading catalogue…" : "No product data available"}</strong>
            <p>Only real records from the shared NEXTVO catalogue will appear here.</p>
          </div>
        )}
      </section>
      <div className="grid three" style={{ marginTop: 18 }}>
        {[
          { href: "/products/new", icon: Package, label: "Create a product" },
          { href: "/import", icon: Plus, label: "Import from a link" },
          { href: "/profit", icon: CircleDollarSign, label: "Estimate product profit" },
        ].map(({ href, icon: Icon, label }) => (
          <Link
            href={href}
            key={href}
            className="card"
            style={{ display: "flex", alignItems: "center", gap: 13, padding: 17 }}
          >
            <span className="metric-icon">
              <Icon size={18} />
            </span>
            <b style={{ fontSize: 12 }}>{label}</b>
            <ArrowUpRight size={15} style={{ marginLeft: "auto", color: "#8292ab" }} />
          </Link>
        ))}
      </div>
    </>
  );
}
