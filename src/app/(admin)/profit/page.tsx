"use client";

import { useMemo, useState } from "react";
import { Calculator, Info } from "lucide-react";
import { formatMoney } from "@/lib/format";

export default function ProfitPage() {
  const [values, setValues] = useState({
    supplier: "",
    currency: "NGN",
    exchange: "1",
    delivery: "",
    packaging: "",
    misc: "",
    feePercent: "0",
    other: "",
    selling: "",
    targetMargin: "25",
  });
  function set(k: keyof typeof values, v: string) {
    setValues((x) => ({ ...x, [k]: v }));
  }
  const result = useMemo(() => {
    const n = (s: string) => Math.max(0, Number(s) || 0);
    const rate = n(values.exchange) || 1;
    const supplier = n(values.supplier) * rate;
    const delivery = n(values.delivery),
      pack = n(values.packaging),
      misc = n(values.misc),
      other = n(values.other),
      price = n(values.selling);
    const total = supplier + delivery + pack + misc + other;
    const fee = (price * n(values.feePercent)) / 100;
    const profit = price - total - fee;
    const margin = price ? (profit / price) * 100 : 0;
    const breakEven = total / (1 - n(values.feePercent) / 100 || 1);
    const target = n(values.targetMargin) / 100;
    const suggested = total / (1 - n(values.feePercent) / 100 - target || 1);
    const markup = total ? (profit / total) * 100 : 0;
    return { total, fee, profit, margin, breakEven, suggested, markup };
  }, [values]);
  const currency = values.currency;
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">UNIT ECONOMICS</div>
          <h1>Profit calculator</h1>
          <p>Estimate per-product cost, margin and break-even price.</p>
        </div>
      </div>
      <div className="notice" style={{ marginBottom: 17 }}>
        <Info size={16} />
        <div>
          <b>Estimate only — not realized profit.</b> This calculator uses the values you enter, assumes a percentage
          processing fee, and does not fetch live exchange rates.
        </div>
      </div>
      <div className="two-col">
        <section className="card">
          <div className="section-title">
            <h2>Cost inputs</h2>
            <Calculator size={18} color="#76a2ff" />
          </div>
          <div className="form-grid">
            <div className="field">
              <label>Supplier price</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={values.supplier}
                onChange={(e) => set("supplier", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Supplier currency</label>
              <select className="select" value={currency} onChange={(e) => set("currency", e.target.value)}>
                {["NGN", "USD", "GBP", "EUR", "CNY", "KES", "GHS"].map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Exchange rate → NGN</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.0001"
                value={values.exchange}
                onChange={(e) => set("exchange", e.target.value)}
              />
              <span className="field-note">Manual rate; enter the current supplier-to-NGN rate.</span>
            </div>
            <div className="field">
              <label>Delivery cost (NGN)</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={values.delivery}
                onChange={(e) => set("delivery", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Packaging (NGN)</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={values.packaging}
                onChange={(e) => set("packaging", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Miscellaneous (NGN)</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={values.misc}
                onChange={(e) => set("misc", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Other expenses (NGN)</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={values.other}
                onChange={(e) => set("other", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Processing fee (%)</label>
              <input
                className="input"
                type="number"
                min="0"
                max="99"
                step="0.1"
                value={values.feePercent}
                onChange={(e) => set("feePercent", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Selling price (NGN)</label>
              <input
                className="input"
                type="number"
                min="0"
                step="0.01"
                value={values.selling}
                onChange={(e) => set("selling", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Target margin (%)</label>
              <input
                className="input"
                type="number"
                min="0"
                max="95"
                step="1"
                value={values.targetMargin}
                onChange={(e) => set("targetMargin", e.target.value)}
              />
            </div>
          </div>
          <p className="field-note" style={{ marginTop: 16 }}>
            Exchange-rate timestamp is not attached because this version uses a manually entered rate and does not call
            an FX provider.
          </p>
        </section>
        <aside className="card">
          <div className="section-title">
            <h2>Estimate results</h2>
            <span className="status-badge amber">Not realized</span>
          </div>
          <div className="stat-line">
            <span>Total estimated cost</span>
            <b>{formatMoney(result.total)}</b>
          </div>
          <div className="stat-line">
            <span>Estimated processing fee</span>
            <b>{formatMoney(result.fee)}</b>
          </div>
          <div className="stat-line">
            <span>Estimated profit</span>
            <b style={{ color: result.profit < 0 ? "#ff9bab" : "#7de0ae" }}>{formatMoney(result.profit)}</b>
          </div>
          <div className="stat-line">
            <span>Profit margin</span>
            <b>{result.margin.toFixed(1)}%</b>
          </div>
          <div className="stat-line">
            <span>Markup on cost</span>
            <b>{result.markup.toFixed(1)}%</b>
          </div>
          <div className="stat-line">
            <span>Break-even price</span>
            <b>{formatMoney(result.breakEven)}</b>
          </div>
          <div className="stat-line">
            <span>Suggested price at {values.targetMargin}% target</span>
            <b>{formatMoney(result.suggested)}</b>
          </div>
          <p className="helper" style={{ marginTop: 16 }}>
            Formula: estimated profit = selling price − costs − percentage processing fee. Actual realized profit
            requires verified paid orders and recorded cost data.
          </p>
        </aside>
      </div>
    </>
  );
}
