"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, Loader2, X } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";

/**
 * The header bell, made real: what was sent, what was suppressed and why — read from
 * nextvo_notification_log — plus the active rules (quiet hours, caps) the automation
 * layer obeys. Read-only by design: the log is insert-only for definer functions and
 * the service role (RLS grants the browser SELECT only), and rule editing already
 * lives on the mobile settings surface, so this panel never duplicates it.
 *
 * Statuses shown are exactly the migration's vocabulary: sent / failed / skipped /
 * skipped_quiet / skipped_dedup / skipped_rate / skipped_day_cap / disabled.
 */

type LogRow = {
  created_at: string;
  status: string;
  schedule_kind: string | null;
  template: string | null;
  recipient_masked: string | null;
  detail: string | null;
  lagos_day: string | null;
};

type RuleRow = {
  kind: string;
  label: string;
  enabled: boolean;
  quiet_from_hour: number;
  quiet_to_hour: number;
  min_minutes_between: number;
  max_per_day: number;
};

const STATUS_LABELS: Record<string, string> = {
  sent: "Sent",
  failed: "Failed",
  skipped: "Skipped",
  skipped_quiet: "Quiet hours",
  skipped_dedup: "Duplicate",
  skipped_rate: "Rate limited",
  skipped_day_cap: "Daily cap",
  disabled: "Disabled",
};

function statusTone(status: string): string {
  if (status === "sent") return "#6ee7a0";
  if (status === "failed") return "#ff9aa2";
  return "#f4c56a";
}

function describeKind(row: LogRow): string {
  if (row.schedule_kind) return row.schedule_kind.replace(/_/g, " ");
  return row.template ? row.template.replace(/_/g, " ") : "Order message";
}

export default function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [log, setLog] = useState<LogRow[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setError("Supabase is not configured, so the notification history cannot be read.");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const client = getSupabaseBrowserClient();
      const [logResult, rulesResult] = await Promise.all([
        client
          .from("nextvo_notification_log")
          .select("created_at,status,schedule_kind,template,recipient_masked,detail,lagos_day")
          .order("created_at", { ascending: false })
          .limit(20),
        client
          .from("nextvo_notification_rules")
          .select("kind,label,enabled,quiet_from_hour,quiet_to_hour,min_minutes_between,max_per_day")
          .order("kind", { ascending: true }),
      ]);
      if (logResult.error) throw logResult.error;
      if (rulesResult.error) throw rulesResult.error;
      setLog((logResult.data ?? []) as LogRow[]);
      setRules((rulesResult.data ?? []) as RuleRow[]);
    } catch (caught) {
      setError(`Notification history could not be loaded: ${safeError(caught)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && log.length === 0 && !loading) void load();
  }, [open, log.length, loading, load]);

  return (
    <div style={{ position: "relative" }}>
      <button
        className="icon-button"
        title={open ? "Close notifications" : "Notifications: what was sent, what was suppressed"}
        aria-expanded={open}
        aria-label="Notifications"
        onClick={() => setOpen((value) => !value)}
      >
        <Bell size={18} />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Notifications"
          style={{
            position: "absolute",
            right: 0,
            top: 40,
            zIndex: 60,
            width: "min(340px, calc(100vw - 24px))",
            maxHeight: "70vh",
            overflowY: "auto",
            background: "#0d1220",
            border: "1px solid rgba(255,255,255,0.14)",
            borderRadius: 12,
            padding: 14,
            boxShadow: "0 14px 40px rgba(0,0,0,0.45)",
            fontSize: 13,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <b>Notifications</b>
            <button className="icon-button" aria-label="Close" onClick={() => setOpen(false)}>
              <X size={15} />
            </button>
          </div>

          {loading && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", opacity: 0.75 }}>
              <Loader2 size={14} className="spin" /> Reading the notification log…
            </div>
          )}
          {error && (
            <div className="notice" role="alert" style={{ marginTop: 4 }}>
              {error}
            </div>
          )}

          {!loading && !error && (
            <>
              <div
                style={{
                  fontSize: 11.5,
                  textTransform: "uppercase",
                  letterSpacing: 0.6,
                  opacity: 0.65,
                  marginBottom: 6,
                }}
              >
                Recent activity
              </div>
              {log.length === 0 ? (
                <p className="helper" style={{ margin: "0 0 10px" }}>
                  Nothing has been recorded yet. Briefings and digests appear here after their first run.
                </p>
              ) : (
                <div style={{ display: "grid", gap: 7, marginBottom: 12 }}>
                  {log.map((row) => (
                    <div
                      key={`${row.created_at}-${row.schedule_kind ?? row.template ?? "msg"}`}
                      style={{ border: "1px solid rgba(255,255,255,0.08)", borderRadius: 8, padding: "7px 9px" }}
                    >
                      <div style={{ display: "flex", gap: 8, justifyContent: "space-between", alignItems: "center" }}>
                        <b style={{ fontSize: 12.5, textTransform: "capitalize" }}>{describeKind(row)}</b>
                        <span style={{ fontSize: 11, color: statusTone(row.status), fontWeight: 700 }}>
                          {STATUS_LABELS[row.status] ?? row.status}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, opacity: 0.7, marginTop: 3 }}>
                        {new Date(row.created_at).toLocaleString(undefined, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                        {row.recipient_masked ? ` · ${row.recipient_masked}` : ""}
                        {row.lagos_day ? ` · Lagos day ${row.lagos_day}` : ""}
                      </div>
                      {row.detail && (
                        <div style={{ fontSize: 11.5, opacity: 0.75, marginTop: 3, whiteSpace: "normal" }}>
                          {row.detail}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div
                style={{
                  fontSize: 11.5,
                  textTransform: "uppercase",
                  letterSpacing: 0.6,
                  opacity: 0.65,
                  marginBottom: 6,
                }}
              >
                Active rules
              </div>
              {rules.length === 0 ? (
                <p className="helper" style={{ margin: 0 }}>
                  No rules are readable — the automation defaults apply.
                </p>
              ) : (
                <div style={{ display: "grid", gap: 5 }}>
                  {rules.map((rule) => (
                    <div key={rule.kind} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ opacity: 0.9 }}>{rule.label}</span>
                      <span style={{ fontSize: 11.5, opacity: 0.7, textAlign: "right" }}>
                        {rule.enabled ? "on" : "off"} · quiet {rule.quiet_from_hour}–{rule.quiet_to_hour}h ·{" "}
                        {rule.max_per_day}/day
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <p className="helper" style={{ marginTop: 10, marginBottom: 0 }}>
                Read-only history. Scheduling and quiet-hour changes are made from the app&apos;s settings.
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
