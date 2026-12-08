"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Clock, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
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
  /** From nextvo_zenitsu_action_registry: how this action is meant to be carried out. */
  execution_mode?: "automatic" | "manual" | "unregistered";
  description?: string;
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
  /** The row being marked done, and what the owner typed. */
  const [executing, setExecuting] = useState<string | null>(null);
  const [executionNote, setExecutionNote] = useState("");
  const [registry, setRegistry] = useState<Record<string, { execution_mode: string; description: string }>>({});
  /** Requests past this age are offered for expiry rather than left to rot. */
  const [sweeping, setSweeping] = useState(false);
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

      // Which actions have code behind them. Best-effort: if this table is missing the
      // page still works, every card simply says "not registered".
      const reg = await supabase.from("nextvo_zenitsu_action_registry").select("action,execution_mode,description");
      if (!reg.error && reg.data) {
        const map: Record<string, { execution_mode: string; description: string }> = {};
        for (const entry of reg.data as Array<{ action: string; execution_mode: string; description: string }>) {
          map[entry.action] = { execution_mode: entry.execution_mode, description: entry.description };
        }
        setRegistry(map);
      }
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

  /**
   * Records that an approved action was carried out.
   *
   * Goes through the API rather than a direct update because there is no UPDATE grant on
   * the approvals table — deliberately. The definer function behind the route checks the
   * caller is an admin, that the request is approved, and that it has not already been
   * recorded.
   */
  async function markExecuted(row: Approval) {
    const note = executionNote.trim();
    if (!note) {
      toast.show("Record what you did, so there is a record of it.", "error");
      return;
    }
    setBusy(row.id);
    try {
      const response = await fetch(`/api/zenitsu/approvals/${row.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ result: note }),
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Could not record that.");
      toast.show("Recorded. Nothing was performed by the system.");
      setExecuting(null);
      setExecutionNote("");
      await load(tab);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setBusy(null);
    }
  }

  /** Marks stale pending requests expired. Nothing is deleted. */
  async function expireStale() {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;
    if (!window.confirm("Mark requests older than 14 days as expired? Nothing is deleted.")) return;
    setSweeping(true);
    try {
      const { data, error: sweepError } = await supabase.rpc("nextvo_zenitsu_expire_approvals", {
        p_older_than_days: 14,
      });
      if (sweepError) throw sweepError;
      const count = Number(data ?? 0);
      toast.show(count === 0 ? "Nothing was older than 14 days." : `${count} request(s) marked expired.`);
      await load(tab);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setSweeping(false);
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
        <div style={{ display: "flex", gap: 8 }}>
          <button className="button" onClick={() => void expireStale()} disabled={sweeping}>
            {sweeping ? <Loader2 size={16} className="spin" /> : <Clock size={16} />} Expire stale
          </button>
          <button className="button" onClick={() => void load(tab)} disabled={loading}>
            <RefreshCw size={16} className={loading ? "spin" : ""} /> Refresh
          </button>
        </div>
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
                      {registry[row.action]?.execution_mode === "automatic"
                        ? "Approved. The system has not carried this out yet."
                        : "Approved, but not yet carried out. Perform it outside this system, then record it below."}
                    </p>
                  )}
                  {registry[row.action]?.execution_mode === "unregistered" || (!registry[row.action] && !loading) ? (
                    <p style={{ margin: "6px 0 0", fontSize: 12.5, opacity: 0.7 }}>
                      This action has no executor registered, so it cannot be carried out from here.
                    </p>
                  ) : null}
                  {row.executed_at && (
                    <p style={{ margin: "6px 0 0", fontSize: 12.5, opacity: 0.85 }}>
                      <CheckCircle2 size={13} style={{ verticalAlign: "-2px" }} /> Carried out{" "}
                      {formatLagos(new Date(row.executed_at))}
                      {row.execution_result ? `: ${row.execution_result}` : ""}
                    </p>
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

                {row.status === "approved" &&
                  !row.executed_at &&
                  registry[row.action]?.execution_mode !== "automatic" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 240 }}>
                      {executing === row.id ? (
                        <>
                          <textarea
                            className="input"
                            rows={2}
                            maxLength={2000}
                            placeholder="What did you do? e.g. Paid supplier invoice #2214 by transfer."
                            value={executionNote}
                            onChange={(event) => setExecutionNote(event.target.value)}
                            aria-label="What was done"
                          />
                          <div style={{ display: "flex", gap: 8 }}>
                            <button
                              className="button primary"
                              onClick={() => void markExecuted(row)}
                              disabled={busy !== null || !executionNote.trim()}
                            >
                              {busy === row.id ? <Loader2 size={16} className="spin" /> : <CheckCircle2 size={16} />}{" "}
                              Record
                            </button>
                            <button
                              className="button"
                              onClick={() => {
                                setExecuting(null);
                                setExecutionNote("");
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </>
                      ) : (
                        <button className="button" onClick={() => setExecuting(row.id)} disabled={busy !== null}>
                          <CheckCircle2 size={16} /> Record that this was carried out
                        </button>
                      )}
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
