"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Clock, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useToast } from "@/components/Toast";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";
import { formatLagos } from "@/lib/lagos-time";

/**
 * Approval centre.
 *
 * This is the only place an approval-required action can be decided. Zenitsu can file a
 * request but has no tool that decides one, which is why the queue is a guarantee rather
 * than a convention.
 *
 * Decisions go through nextvo_zenitsu_decide_approval, a definer function that records
 * who decided and when in a single atomic step. There is no direct UPDATE grant on the
 * table: a pending request cannot be edited, only decided, and it can only be decided
 * once.
 */

type Status = "pending" | "approved" | "rejected" | "expired";

type Approval = {
  id: string;
  action: string;
  summary: string;
  reason: string;
  estimated_cost_ngn: number | null;
  status: Status;
  requested_at: string;
  decided_at: string | null;
  decision_note: string | null;
  executed_at: string | null;
  execution_result: string | null;
};

/** Plain-language names, because `change_payment_settings` is not english. */
const ACTION_LABELS: Record<string, string> = {
  supplier_purchase: "Supplier purchase",
  issue_refund: "Issue a refund",
  send_payment: "Send a payment",
  send_customer_offer: "Send a customer an offer",
  send_supplier_commitment: "Commit to a supplier",
  send_email: "Send an email",
  change_security_settings: "Change security settings",
  change_payment_settings: "Change payment settings",
  publish_product: "Publish a product",
  change_prices: "Change prices",
};

const MIGRATION = "supabase/migrations/20261206140000_nextvo_zenitsu_agent.sql";

const TABS: Array<{ key: Status; label: string }> = [
  { key: "pending", label: "Waiting on you" },
  { key: "approved", label: "Approved" },
  { key: "rejected", label: "Rejected" },
];

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action.replace(/_/g, " ");
}

export default function ApprovalsPage() {
  const [rows, setRows] = useState<Approval[]>([]);
  const [tab, setTab] = useState<Status>("pending");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [missingSetup, setMissingSetup] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();

  const load = useCallback(async (status: Status) => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: queryError } = await supabase
        .from("nextvo_zenitsu_approvals")
        .select(
          "id,action,summary,reason,estimated_cost_ngn,status,requested_at,decided_at,decision_note,executed_at,execution_result",
        )
        .eq("status", status)
        .order("requested_at", { ascending: false })
        .limit(100);
      if (queryError) {
        // 42P01 is "relation does not exist": the migration has not been applied.
        if (queryError.code === "42P01" || /does not exist/i.test(queryError.message)) {
          setMissingSetup(true);
          setRows([]);
          return;
        }
        throw queryError;
      }
      setMissingSetup(false);
      setRows((data ?? []) as Approval[]);
    } catch (caught) {
      setError(`${safeError(caught)} Apply ${MIGRATION} to enable the approval queue.`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(tab);
  }, [load, tab]);

  async function decide(row: Approval, approve: boolean) {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;

    // The request is irreversible and, for money actions, it is the authorisation itself.
    // So it is confirmed in words rather than fired on a single tap.
    const verb = approve ? "Approve" : "Reject";
    const confirmed = window.confirm(
      `${verb} this request?\n\n${actionLabel(row.action)}\n${row.summary}\n\n` +
        (approve
          ? "Approving records your authorisation. Whatever performs the action will then run it."
          : "Rejecting closes the request. Nothing will be performed."),
    );
    if (!confirmed) return;

    setBusy(row.id);
    try {
      const { data, error: rpcError } = await supabase.rpc("nextvo_zenitsu_decide_approval", {
        p_id: row.id,
        p_approve: approve,
        p_note: null,
      });
      if (rpcError) throw rpcError;
      const decided = (data ?? {}) as { status?: string };
      if (decided.status !== (approve ? "approved" : "rejected")) {
        throw new Error("The request was not updated. It may already have been decided.");
      }
      toast.show(approve ? "Approved." : "Rejected.");
      await load(tab);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setBusy(null);
    }
  }

  const pendingCount = tab === "pending" ? rows.length : null;

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">AUTHORITY</div>
          <h1>Approvals</h1>
          <p>
            Money and binding actions wait here. Zenitsu can prepare a request, but nothing is spent, refunded, sent or
            published until you decide it.
          </p>
        </div>
        <button className="button" onClick={() => void load(tab)} disabled={loading}>
          <RefreshCw size={16} className={loading ? "spin" : ""} /> Refresh
        </button>
      </div>

      <div className="pill-row" style={{ marginBottom: 16 }}>
        {TABS.map((entry) => (
          <button
            key={entry.key}
            className={entry.key === tab ? "pill active" : "pill"}
            onClick={() => setTab(entry.key)}
            aria-pressed={entry.key === tab}
          >
            {entry.label}
            {entry.key === "pending" && pendingCount ? ` (${pendingCount})` : ""}
          </button>
        ))}
      </div>

      {missingSetup && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <AlertTriangle size={17} />
          <div>
            The approval queue is not set up yet. Apply <code>{MIGRATION}</code> to enable it.
          </div>
        </div>
      )}

      {error && !missingSetup && (
        <div className="notice error" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}

      {loading ? (
        <div className="empty-state">
          <Loader2 size={22} className="spin" />
          <p>Reading the queue…</p>
        </div>
      ) : rows.length === 0 && !missingSetup ? (
        <div className="empty-state">
          <div className="empty-icon">
            <ShieldCheck size={20} />
          </div>
          <strong>{tab === "pending" ? "Nothing waiting on you" : "Nothing here yet"}</strong>
          <p>
            {tab === "pending"
              ? "When Zenitsu needs authority for something, the request appears here with what it costs and why."
              : "Decided requests stay listed so there is a record of who approved what."}
          </p>
        </div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {rows.map((row) => (
            <section className="card" key={row.id} style={{ padding: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 320px", minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <b style={{ fontSize: 15.5 }}>{actionLabel(row.action)}</b>
                    {row.estimated_cost_ngn !== null && (
                      <span className="pill">{formatMoney(row.estimated_cost_ngn)}</span>
                    )}
                  </div>
                  <p style={{ margin: "8px 0 0", lineHeight: 1.55 }}>{row.summary}</p>
                  {row.reason && <p style={{ margin: "6px 0 0", opacity: 0.72, fontSize: 13.5 }}>{row.reason}</p>}
                  <p style={{ margin: "10px 0 0", fontSize: 12, opacity: 0.55 }}>
                    <Clock size={12} style={{ verticalAlign: "-1px" }} /> Requested{" "}
                    {formatLagos(new Date(row.requested_at))}
                    {row.decided_at ? ` · decided ${formatLagos(new Date(row.decided_at))}` : ""}
                  </p>
                  {row.decision_note && (
                    <p style={{ margin: "6px 0 0", fontSize: 13, opacity: 0.75 }}>Note: {row.decision_note}</p>
                  )}
                  {row.status === "approved" && !row.executed_at && (
                    <p style={{ margin: "8px 0 0", fontSize: 12.5, color: "#f0b443" }}>
                      Approved, but not yet carried out.
                    </p>
                  )}
                  {row.execution_result && (
                    <p style={{ margin: "6px 0 0", fontSize: 12.5, opacity: 0.75 }}>{row.execution_result}</p>
                  )}
                </div>

                {row.status === "pending" && (
                  <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                    <button className="button primary" onClick={() => void decide(row, true)} disabled={busy !== null}>
                      {busy === row.id ? <Loader2 size={16} className="spin" /> : <Check size={16} />} Approve
                    </button>
                    <button className="button danger" onClick={() => void decide(row, false)} disabled={busy !== null}>
                      <X size={16} /> Reject
                    </button>
                  </div>
                )}
              </div>
            </section>
          ))}
        </div>
      )}

      <div className="notice" style={{ marginTop: 16 }}>
        <ShieldCheck size={16} />
        <div>
          <b>Approving is not the same as done.</b> Approval records your authorisation and is kept with who decided and
          when. Until an action has actually run, its card says so.
        </div>
      </div>

      {toast.element}
    </>
  );
}
