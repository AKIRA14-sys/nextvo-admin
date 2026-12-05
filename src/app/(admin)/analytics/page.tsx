"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { BarChart3, RefreshCw } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError, titleCase } from "@/lib/format";

const COLORS = ["#4b7dff", "#8959ed", "#29bc88", "#f0b443", "#fa7189", "#35b6ca"];
type ProductRow = {
  id: string;
  name: string;
  active: boolean;
  stock_quantity: number;
  price_ngn: number;
  category_id: string;
};
type StatusCount = { status: string; count: number };

export default function AnalyticsPage() {
  const [range, setRange] = useState("30 days");
  const [orderTotals, setOrderTotals] = useState<StatusCount[]>([]);
  const [orderTotal, setOrderTotal] = useState<number | null>(null);
  const [paymentTotal, setPaymentTotal] = useState<number | null>(null);
  const [revenue, setRevenue] = useState<number | null>(null);
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const db = getSupabaseBrowserClient();
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - (range === "7 days" ? 6 : range === "This month" ? end.getDate() - 1 : 29));
    const bounds = { p_start: start.toISOString(), p_end: end.toISOString() };

    // Aggregates are computed in Postgres. Summing a capped client page used to
    // undercount revenue as soon as the ledger exceeded 1000 rows.
    const [totals, payments, verifiedRevenue, productRows] = await Promise.all([
      db.rpc("nextvo_admin_order_totals", bounds),
      db.rpc("nextvo_admin_verified_payment_count", bounds),
      db.rpc("nextvo_admin_verified_revenue", bounds),
      db
        .from("products")
        .select("id,name,active,stock_quantity,price_ngn,category_id")
        .order("created_at", { ascending: false })
        .limit(200),
    ]);

    const failure = totals.error || payments.error || verifiedRevenue.error || productRows.error;
    if (failure) {
      setError(
        `${safeError(failure)} Check admin SQL setup: the analytics aggregate functions are created by supabase/admin-setup.sql.`,
      );
      setOrderTotals([]);
      setOrderTotal(null);
      setPaymentTotal(null);
      setRevenue(null);
      setProducts([]);
      setLoading(false);
      return;
    }

    const rows = (totals.data || []) as { status: string; order_count: number | string }[];
    setOrderTotals(rows.map((row) => ({ status: row.status, count: Number(row.order_count) })));
    setOrderTotal(rows.reduce((sum, row) => sum + Number(row.order_count), 0));
    setPaymentTotal(Number(payments.data || 0));
    setRevenue(verifiedRevenue.data === null ? null : Number(verifiedRevenue.data));
    setProducts((productRows.data || []) as ProductRow[]);
    setLoading(false);
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);

  const statusData = orderTotals.map((row) => ({ name: titleCase(row.status), value: row.count }));
  const productPerformance = products
    .filter((p) => p.active)
    .sort((a, b) => Number(b.stock_quantity) - Number(a.stock_quantity))
    .slice(0, 6)
    .map((p) => ({
      name: p.name.length > 17 ? p.name.slice(0, 17) + "…" : p.name,
      stock: Number(p.stock_quantity || 0),
    }));

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">BUSINESS INTELLIGENCE</div>
          <h1>Analytics</h1>
          <p>
            Order counts come from order rows. Revenue comes only from the trusted, read-only payment ledger; a legacy
            order status is not verification.
          </p>
        </div>
        <div className="actions">
          <select className="select" style={{ width: 140 }} value={range} onChange={(e) => setRange(e.target.value)}>
            {["7 days", "30 days", "This month"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
          <button className="button ghost" onClick={load}>
            <RefreshCw size={15} />
            Refresh
          </button>
        </div>
      </div>
      {error && (
        <div className="notice error" style={{ marginBottom: 15 }}>
          {error}
        </div>
      )}
      <div className="grid metrics">
        <div className="card metric-card">
          <div className="metric-top">Verified revenue</div>
          <div className="metric-value">{loading ? "…" : revenue === null ? "—" : formatMoney(revenue)}</div>
          <div className="metric-note">Trusted webhook ledger · NGN</div>
        </div>
        <div className="card metric-card purple">
          <div className="metric-top">Existing orders</div>
          <div className="metric-value">{loading ? "…" : (orderTotal ?? "—")}</div>
          <div className="metric-note">Status distribution</div>
        </div>
        <div className="card metric-card green">
          <div className="metric-top">Published products</div>
          <div className="metric-value">{loading ? "…" : products.filter((p) => p.active).length}</div>
          <div className="metric-note">From shared catalogue</div>
        </div>
        <div className="card metric-card amber">
          <div className="metric-top">Paid orders</div>
          <div className="metric-value">{loading ? "…" : (paymentTotal ?? "—")}</div>
          <div className="metric-note">Webhook-verified ledger entries</div>
        </div>
      </div>
      <div className="grid two">
        <section className="card chart-card">
          <div className="section-title">
            <h2>Orders by status</h2>
            <span className="tag">Real order rows</span>
          </div>
          {statusData.length ? (
            <div className="chart-holder">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={statusData}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={60}
                    outerRadius={90}
                    paddingAngle={4}
                  >
                    {statusData.map((_, i) => (
                      <Cell key={i} fill={COLORS[i % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={{ background: "#111722", border: "1px solid #34415a", borderRadius: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <BarChart3 size={20} />
              </div>
              <strong>{loading ? "Loading orders…" : "No order data yet"}</strong>
              <p>Order distribution appears after real orders exist.</p>
            </div>
          )}
        </section>
        <section className="card chart-card">
          <div className="section-title">
            <h2>Catalogue stock snapshot</h2>
            <span className="tag">Not a sales ranking</span>
          </div>
          {productPerformance.length ? (
            <div className="chart-holder">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={productPerformance} layout="vertical" margin={{ left: 0, right: 15 }}>
                  <CartesianGrid stroke="#273246" horizontal={false} />
                  <XAxis type="number" stroke="#697892" fontSize={10} />
                  <YAxis type="category" dataKey="name" width={100} stroke="#9aa7bc" fontSize={10} />
                  <Tooltip contentStyle={{ background: "#111722", border: "1px solid #34415a", borderRadius: 12 }} />
                  <Bar dataKey="stock" name="Current stock" radius={[0, 6, 6, 0]}>
                    {productPerformance.map((_, i) => (
                      <Cell key={i} fill={COLORS[i % COLORS.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <BarChart3 size={20} />
              </div>
              <strong>{loading ? "Loading catalogue…" : "No product records yet"}</strong>
              <p>
                Best-seller and category performance need verified paid line-item data. Stock is not treated as sales.
              </p>
            </div>
          )}
        </section>
      </div>
      <div className="notice warn" style={{ marginTop: 17 }}>
        <BarChart3 size={16} />
        <div>
          <b>Unconfigured data sources:</b> profit trends require recorded supplier cost data and verified payments;
          customer growth needs approved profile access; payment distribution and provider references need an actual
          payment integration. None are fabricated.
        </div>
      </div>
    </>
  );
}
