"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, RefreshCw, TrendingDown } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";
import {
  SUPPLIER_CURRENCIES,
  assessMargin,
  belowTargetCount,
  parseRates,
  sortByMargin,
  type RateTable,
  type MarginAssessment,
} from "@/lib/margin";

type Row = {
  product_id: string;
  name: string;
  price_ngn: number;
  supplier_price: number | null;
  supplier_currency: string | null;
  last_change: string | null;
};

const RATES_KEY = "nextvo.admin.fxRates";
const TARGET_KEY = "nextvo.admin.marginTarget";

/**
 * Reads rates and target from localStorage rather than the database on purpose: an
 * exchange rate is an operating assumption, not store data, and it changes hourly.
 * Persisting a stale rate server-side would quietly misprice every margin.
 */
function readStored(key: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export default function MarginWatchPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [rateInputs, setRateInputs] = useState<Record<string, string>>({ USD: "", GBP: "", EUR: "", CNY: "" });
  const [target, setTarget] = useState("25");

  useEffect(() => {
    const stored = readStored(RATES_KEY, "");
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as Record<string, string>;
        setRateInputs((current) => ({ ...current, ...parsed }));
      } catch {
        // A corrupt value must not break the page; fall back to blanks.
      }
    }
    setTarget(readStored(TARGET_KEY, "25"));
  }, []);

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      // The RPC sorts by margin server-side; rates are applied in the browser so the
      // whole list re-prices instantly when a rate changes, without a round trip.
      const { data, error } = await getSupabaseBrowserClient().rpc("nextvo_admin_margin_watch", {
        p_target: Number(target) || 0,
        p_rates: {},
        p_limit: 200,
      });
      if (error) {
        setError(`${safeError(error)} Apply the Admin SQL update to enable margin watch.`);
        setRows([]);
      } else setRows((data || []) as Row[]);
    } catch (caught) {
      setError(`Could not load margins: ${safeError(caught)}`);
    } finally {
      setLoading(false);
    }
  }, [target]);

  useEffect(() => {
    void load();
  }, [load]);

  const rates: RateTable = useMemo(() => parseRates(rateInputs), [rateInputs]);
  const targetPercent = Number(target) || 0;

  const assessed = useMemo(
    () =>
      sortByMargin(
        rows.map((row) => ({
          row,
          assessment: assessMargin(
            { price_ngn: row.price_ngn, supplier_price: row.supplier_price, supplier_currency: row.supplier_currency },
            rates,
            targetPercent,
          ) as MarginAssessment,
        })),
      ),
    [rows, rates, targetPercent],
  );

  const atRisk = belowTargetCount(assessed);
  const unknown = assessed.filter((entry) => entry.assessment.unknown).length;

  function updateRate(currency: string, value: string) {
    const next = { ...rateInputs, [currency]: value };
    setRateInputs(next);
    try {
      window.localStorage.setItem(RATES_KEY, JSON.stringify(next));
    } catch {
      // Private browsing can refuse writes; the page still works for this session.
    }
  }

  function updateTarget(value: string) {
    setTarget(value);
    try {
      window.localStorage.setItem(TARGET_KEY, value);
    } catch {
      /* ignore */
    }
  }

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">UNIT ECONOMICS</div>
          <h1>Margin watch</h1>
          <p>Products already in the catalogue, sorted by the margin they actually earn after supplier cost.</p>
        </div>
        <button className="button" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={16} className={loading ? "spin" : ""} /> Refresh
        </button>
      </div>

      <div className="notice" style={{ marginBottom: 17 }}>
        <AlertTriangle size={16} />
        <div>
          <b>{"Supplier cost is a saved reference price, not a live quote."}</b> No exchange rates are fetched. Enter
          the rates you are actually trading at, and they stay on this device.
        </div>
      </div>

      <section className="card" style={{ marginBottom: 17 }}>
        <div className="section-title">
          <h2>Assumptions</h2>
          <TrendingDown size={18} color="#76a2ff" />
        </div>
        <div className="form-grid">
          <div className="field">
            <label>Target margin (%)</label>
            <input
              className="input"
              type="number"
              min={0}
              max={95}
              value={target}
              onChange={(event) => updateTarget(event.target.value)}
            />
            <p className="field-note">Anything below this is flagged.</p>
          </div>
          {SUPPLIER_CURRENCIES.filter((code) => code !== "NGN").map((code) => (
            <div className="field" key={code}>
              <label>{code} to NGN</label>
              <input
                className="input"
                inputMode="decimal"
                placeholder="Not set"
                value={rateInputs[code] ?? ""}
                onChange={(event) => updateRate(code, event.target.value)}
              />
              <p className="field-note">
                {rateInputs[code] ? `1 ${code} = ₦${rateInputs[code]}` : `No ${code} rate entered`}
              </p>
            </div>
          ))}
        </div>
      </section>

      {error && (
        <div className="notice danger" style={{ marginBottom: 17 }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      )}

      <div className="metric-grid" style={{ marginBottom: 17 }}>
        <div className="metric">
          <span>Below target</span>
          <b>{atRisk}</b>
          <small>of {assessed.length - unknown} priced products</small>
        </div>
        <div className="metric">
          <span>Cannot be assessed</span>
          <b>{unknown}</b>
          <small>missing a supplier price or rate</small>
        </div>
      </div>

      <section className="card">
        <div className="section-title">
          <h2>Products</h2>
        </div>
        {loading ? (
          <p className="helper">Loading margins…</p>
        ) : assessed.length === 0 ? (
          <p className="helper">No products have a saved supplier price yet. Add one on a product to see its margin.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Price</th>
                  <th>Supplier cost</th>
                  <th>Landed cost</th>
                  <th>Margin</th>
                  <th>Last price change</th>
                </tr>
              </thead>
              <tbody>
                {assessed.map(({ row, assessment }) => (
                  <tr key={row.product_id}>
                    <td>
                      <Link href={`/products/${row.product_id}`}>{row.name}</Link>
                    </td>
                    <td>{formatMoney(row.price_ngn)}</td>
                    <td>
                      {row.supplier_price === null
                        ? "—"
                        : `${row.supplier_currency || "?"} ${row.supplier_price.toFixed(2)}`}
                    </td>
                    <td>{assessment.cost.known ? formatMoney(assessment.cost.costNgn) : "—"}</td>
                    <td>
                      {assessment.unknown ? (
                        <span
                          className="status-badge amber"
                          title={assessment.cost.known ? "Price missing" : assessment.cost.reason}
                        >
                          Unknown
                        </span>
                      ) : (
                        <span className={`status-badge ${assessment.belowTarget ? "danger" : "green"}`}>
                          {assessment.margin?.toFixed(1)}%
                        </span>
                      )}
                    </td>
                    <td>{row.last_change ? new Date(row.last_change).toLocaleDateString() : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
