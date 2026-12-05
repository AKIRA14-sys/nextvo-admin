"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CreditCard, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";

type Payment = {
  id: string;
  provider: string;
  payment_reference: string;
  order_id: string;
  amount: number;
  currency_code: string;
  payment_method: string;
  status: "pending" | "verified" | "failed" | "refunded";
  created_at: string;
  verified_at: string | null;
};
export default function PaymentsPage() {
  const [rows, setRows] = useState<Payment[]>([]);
  const [status, setStatus] = useState("all");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    const { data, error } = await getSupabaseBrowserClient()
      .from("nextvo_verified_payments")
      .select(
        "id,provider,payment_reference,order_id,amount,currency_code,payment_method,status,created_at,verified_at",
      )
      .order("created_at", { ascending: false })
      .limit(200);
    if (error)
      setError(
        `Trusted payment ledger is unavailable: ${safeError(error)} Apply the Admin SQL setup and configure a server-side payment webhook.`,
      );
    else setRows((data || []) as Payment[]);
    setLoading(false);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const filtered = useMemo(
    () =>
      rows.filter(
        (p) =>
          (status === "all" || p.status === status) &&
          `${p.payment_reference} ${p.order_id} ${p.provider} ${p.payment_method}`
            .toLowerCase()
            .includes(query.toLowerCase()),
      ),
    [rows, status, query],
  );
  const verified = rows.filter((p) => p.status === "verified");
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">PAYMENT RECORDS</div>
          <h1>Payments</h1>
          <p>Read-only verified ledger. A legacy order payment status does not confirm a payment.</p>
        </div>
        <button className="button ghost" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} />
          Refresh
        </button>
      </div>
      <div className="notice warn" style={{ marginBottom: 16 }}>
        <ShieldCheck size={16} />
        <div>
          <b>Verification is backend-only.</b> This website cannot mark an order as paid. The storefront checkout is
          disabled and no provider webhook is configured. Only trusted server-side verification should write payment
          events to this ledger.
        </div>
      </div>
      {error && (
        <div className="notice error" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          {error}
        </div>
      )}
      <div className="grid metrics">
        <div className="card metric-card">
          <div className="metric-top">Verified ledger entries</div>
          <div className="metric-value">{loading ? "…" : verified.length}</div>
          <div className="metric-note">Latest 200 payment events</div>
        </div>
        <div className="card metric-card purple">
          <div className="metric-top">All recorded events</div>
          <div className="metric-value">{loading ? "…" : rows.length}</div>
          <div className="metric-note">Pending, verified, failed or refunded</div>
        </div>
      </div>
      <section className="card">
        <div className="toolbar">
          <div className="search-box">
            <Search size={16} />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search payment, order or provider"
            />
          </div>
          <div className="pill-row">
            {["all", "pending", "verified", "failed", "refunded"].map((v) => (
              <button className={`pill${status === v ? " active" : ""}`} key={v} onClick={() => setStatus(v)}>
                {v[0].toUpperCase() + v.slice(1)}
              </button>
            ))}
          </div>
        </div>
        {loading ? (
          <div className="empty-state">
            <CreditCard size={22} />
            <strong>Loading trusted payment records…</strong>
          </div>
        ) : filtered.length ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Payment reference</th>
                  <th>Order reference</th>
                  <th>Amount</th>
                  <th>Method / provider</th>
                  <th>Date</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((p) => (
                  <tr key={p.id}>
                    <td data-label="Payment reference">
                      <b>{p.payment_reference}</b>
                    </td>
                    <td data-label="Order reference">#{p.order_id.slice(0, 8).toUpperCase()}</td>
                    <td data-label="Amount" className="money">
                      {formatMoney(p.amount, p.currency_code)}
                    </td>
                    <td data-label="Method / provider">
                      {p.payment_method} · {p.provider}
                    </td>
                    <td data-label="Date">{new Date(p.verified_at || p.created_at).toLocaleString()}</td>
                    <td data-label="Status">
                      <span
                        className={`status-badge ${p.status === "verified" ? "green" : p.status === "failed" || p.status === "refunded" ? "red" : "amber"}`}
                      >
                        {p.status}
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
              <CreditCard size={20} />
            </div>
            <strong>{error ? "Ledger setup needed" : "No trusted payment events yet"}</strong>
            <p>
              No payment information is fabricated from order statuses. This stays empty until a trusted backend writes
              verified events.
            </p>
          </div>
        )}
      </section>
    </>
  );
}
