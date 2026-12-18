"use client";

/**
 * Admin Dashboard → AI Management → Zenitsu AI Control Centre.
 *
 * Every control on this page is wired to a real backend endpoint:
 *  - provider status and per-task model eligibility come from GET /api/ai/management,
 *    which computes them with the same registry the gateway runs — never a guess;
 *  - "Set as primary", the strict toggle and "Revert" all go through POST /api/ai/models,
 *    which tests the model on the CONVERSATION task before anything is saved and refuses
 *    incompatible models with the reason;
 *  - the playground runs a real, capped, read-only completion (no tools, no database
 *    writes — it can never publish, purchase, pay or modify a record).
 *
 * No secret is read here: the browser never sees an API key, a key name's value, or
 * anything derived from one beyond the booleans this page's API returns.
 */

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { Activity, Bot, CheckCircle2, FlaskConical, Lock, RefreshCw, Save, ShieldCheck, Zap } from "lucide-react";

type ModelInfo = {
  id: string;
  label: string;
  cost: string;
  enabled: boolean;
  tasks: Record<string, boolean>;
};

type ProviderInfo = {
  id: string;
  label: string;
  status: "connected" | "missing_config" | "disabled" | "unavailable";
  hasKey: boolean;
  models: ModelInfo[];
};

type Assignment = {
  preferred: { provider: string; id: string } | null;
  lastKnownGood: { provider: string; id: string } | null;
  strict: boolean;
};

type ManagementData = {
  providers: ProviderInfo[];
  assignment: Assignment;
  allowPaid: boolean;
  tasks: string[];
  note?: string;
};

type TestResult = {
  ok: boolean;
  error?: string;
  latencyMs?: number;
  replyText?: string;
  task?: string;
  supportedTasks?: Record<string, boolean>;
};

type Slot = {
  provider: string;
  id: string;
  task: string;
  message: string;
  running: boolean;
  result: TestResult | null;
};

const STATUS_STYLES: Record<ProviderInfo["status"], { label: string; color: string }> = {
  connected: { label: "Connected", color: "#22c55e" },
  missing_config: { label: "Missing config", color: "#f59e0b" },
  disabled: { label: "Disabled", color: "#94a3b8" },
  unavailable: { label: "Unavailable", color: "#ef4444" },
};

const cardStyle: CSSProperties = {
  background: "rgba(255,255,255,0.03)",
  border: "1px solid rgba(255,255,255,0.09)",
  borderRadius: 12,
  padding: "14px 16px",
};

const labelStyle: CSSProperties = { fontSize: 12, opacity: 0.65, display: "block", marginBottom: 6 };

type UsageTotals = {
  attempts: number;
  successes: number;
  failures: number;
  avg_latency_ms: number;
  fallbacks: number;
  fallback_available: boolean;
};

type UsagePayload = {
  summary: {
    totals: UsageTotals;
    by_task: Array<{ task: string; attempts: number; successes: number; failures: number; avg_latency_ms: number }>;
    by_model: Array<{
      provider: string;
      model: string;
      attempts: number;
      failures: number;
      avg_latency_ms: number;
      top_failure: string | null;
    }>;
    recent: Array<{
      at: string;
      task: string;
      provider: string;
      model: string;
      requested_model: string | null;
      outcome: "ok" | "failed";
      latency_ms: number;
      failure: string | null;
      fallback_used: boolean | null;
    }>;
  };
  exact_total: number;
  capped: boolean;
  scanned: number;
  fallback_available: boolean;
  note?: string;
};

function emptySlot(provider: string, id: string, task: string, message: string): Slot {
  return { provider, id, task, message, running: false, result: null };
}

export default function AiManagementPage() {
  const [data, setData] = useState<ManagementData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [slotA, setSlotA] = useState<Slot>(() => emptySlot("", "", "conversation", "Hello — confirm you are online."));
  const [slotB, setSlotB] = useState<Slot>(() => emptySlot("", "", "conversation", "Hello — confirm you are online."));
  const [usage, setUsage] = useState<UsagePayload | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageFilters, setUsageFilters] = useState({ from: "", provider: "", task: "", outcome: "" });

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/ai/management");
      const payload = (await response.json().catch(() => ({}))) as ManagementData & { error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not read the AI management state.");
      setData(payload);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not read the AI management state.");
    }
  }, []);

  const loadUsage = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (usageFilters.from) params.set("from", usageFilters.from);
      if (usageFilters.provider) params.set("provider", usageFilters.provider);
      if (usageFilters.task) params.set("task", usageFilters.task);
      if (usageFilters.outcome) params.set("outcome", usageFilters.outcome);
      const query = params.toString();
      const response = await fetch(`/api/ai/usage${query ? `?${query}` : ""}`);
      const payload = (await response.json().catch(() => ({}))) as UsagePayload & { error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not read usage.");
      setUsage(payload);
      setUsageError(null);
    } catch (caught) {
      setUsageError(caught instanceof Error ? caught.message : "Could not read usage.");
    }
  }, [usageFilters]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const allModels = (data?.providers ?? []).flatMap((provider) =>
    provider.models.map((model) => ({ ...model, providerId: provider.id, providerLabel: provider.label })),
  );
  const conversationModels = allModels.filter((model) => model.tasks.conversation);

  const runTest = useCallback(async (slot: Slot, setSlot: (next: Slot) => void) => {
    if (!slot.provider || !slot.id) {
      setSlot({ ...slot, result: { ok: false, error: "Pick a provider and model first." } });
      return;
    }
    setSlot({ ...slot, running: true, result: null });
    try {
      const response = await fetch("/api/ai/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test",
          provider: slot.provider,
          id: slot.id,
          task: slot.task,
          message: slot.message.trim() || undefined,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as TestResult & { error?: string };
      setSlot({
        ...slot,
        running: false,
        result: payload.ok
          ? {
              ok: true,
              latencyMs: payload.latencyMs,
              replyText: payload.replyText,
              task: payload.task,
              supportedTasks: payload.supportedTasks,
            }
          : { ok: false, error: payload.error || "The test failed." },
      });
    } catch {
      setSlot({ ...slot, running: false, result: { ok: false, error: "The network failed during the test." } });
    }
  }, []);

  const postModel = useCallback(
    async (body: Record<string, unknown>, label: string): Promise<{ ok: boolean; error?: string }> => {
      setBusy(label);
      setNotice(null);
      try {
        const response = await fetch("/api/ai/models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; saved?: boolean };
        if (!response.ok || payload.error) {
          setNotice(payload.error || "That action failed.");
          return { ok: false, error: payload.error };
        }
        setNotice(label === "strict" ? "Strict mode updated." : "Saved.");
        await load();
        return { ok: true };
      } catch {
        setNotice("The network failed — nothing was changed.");
        return { ok: false, error: "network" };
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const setPrimary = useCallback(
    async (provider: string, id: string) => {
      await postModel({ action: "save", provider, id, task: "conversation" }, "primary");
    },
    [postModel],
  );

  const setStrict = useCallback(
    async (value: boolean) => {
      const preferred = data?.assignment.preferred;
      if (!preferred) return;
      await postModel(
        { action: "save", provider: preferred.provider, id: preferred.id, task: "conversation", strict: value },
        "strict",
      );
    },
    [data, postModel],
  );

  const revert = useCallback(async () => {
    await postModel({ action: "revert" }, "revert");
  }, [postModel]);

  const renderSlot = (slot: Slot, setSlot: (next: Slot) => void, title: string) => (
    <div style={{ ...cardStyle, flex: "1 1 300px", minWidth: 280 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
        <FlaskConical size={15} />
        <strong style={{ fontSize: 13.5 }}>{title}</strong>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <select
          className="input"
          style={{ flex: "1 1 130px", minWidth: 120 }}
          value={slot.provider}
          onChange={(event) => {
            const provider = event.target.value;
            const first = allModels.find((model) => model.providerId === provider);
            setSlot({ ...slot, provider, id: first?.id ?? "" });
          }}
        >
          <option value="">Provider…</option>
          {(data?.providers ?? []).map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.label}
            </option>
          ))}
        </select>
        <select
          className="input"
          style={{ flex: "2 1 170px", minWidth: 150 }}
          value={slot.id}
          onChange={(event) => setSlot({ ...slot, id: event.target.value })}
        >
          <option value="">Model…</option>
          {allModels
            .filter((model) => !slot.provider || model.providerId === slot.provider)
            .map((model) => (
              <option key={`${model.providerId}:${model.id}`} value={model.id}>
                {model.label}
                {model.tasks.conversation ? "" : " (not for conversation)"}
              </option>
            ))}
        </select>
        <select
          className="input"
          style={{ flex: "1 1 120px", minWidth: 110 }}
          value={slot.task}
          onChange={(event) => setSlot({ ...slot, task: event.target.value })}
        >
          {(data?.tasks ?? ["conversation"]).map((task) => (
            <option key={task} value={task}>
              {task}
            </option>
          ))}
        </select>
      </div>
      <textarea
        className="input"
        rows={2}
        style={{ width: "100%", resize: "vertical", marginBottom: 8, fontSize: 13 }}
        placeholder="Test message (optional — a one-word ping is used when empty)"
        value={slot.message}
        onChange={(event) => setSlot({ ...slot, message: event.target.value })}
        maxLength={500}
      />
      <button
        className="button primary"
        onClick={() => void runTest(slot, setSlot)}
        disabled={slot.running || !slot.provider || !slot.id}
        style={{ width: "100%" }}
      >
        {slot.running ? "Testing…" : "Run test"}
      </button>
      {slot.result && (
        <div style={{ marginTop: 10, fontSize: 12.5, lineHeight: 1.55 }}>
          {slot.result.ok ? (
            <>
              <div style={{ color: "#22c55e", display: "flex", gap: 6, alignItems: "center" }}>
                <CheckCircle2 size={14} /> Success · {slot.result.latencyMs ?? "?"} ms · task {slot.result.task}
              </div>
              {slot.result.replyText && (
                <div style={{ opacity: 0.85, marginTop: 6, wordBreak: "break-word" }}>“{slot.result.replyText}”</div>
              )}
              {slot.result.supportedTasks && (
                <div style={{ opacity: 0.65, marginTop: 6 }}>
                  Runs on:{" "}
                  {Object.entries(slot.result.supportedTasks)
                    .filter(([, ok]) => ok)
                    .map(([task]) => task)
                    .join(", ") || "no tasks"}
                </div>
              )}
            </>
          ) : (
            <div style={{ color: "#f87171" }}>Failed: {slot.result.error}</div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <main style={{ padding: "18px 16px 40px", maxWidth: 1080, margin: "0 auto" }}>
      <div style={{ fontSize: 12, opacity: 0.6, marginBottom: 4 }}>Admin Dashboard → AI Management</div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <Bot size={22} />
        <h1 style={{ fontSize: 21, margin: 0 }}>Zenitsu AI Control Centre</h1>
        <button
          className="button"
          onClick={() => void load()}
          title="Reload live configuration"
          style={{ marginLeft: "auto" }}
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>
      <p style={{ fontSize: 13, opacity: 0.75, marginTop: 8, lineHeight: 1.6 }}>
        Model selection, provider status and testing are computed from the live registry and server-side configuration.
        API key values never leave the server.
      </p>

      {error && (
        <div style={{ ...cardStyle, borderColor: "#ef4444", color: "#f87171", fontSize: 13, marginTop: 12 }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ ...cardStyle, borderColor: "rgba(255,255,255,0.2)", fontSize: 13, marginTop: 12 }}>{notice}</div>
      )}

      {/* Provider status */}
      <section style={{ marginTop: 18 }}>
        <h2 style={{ fontSize: 15, display: "flex", gap: 8, alignItems: "center" }}>
          <Activity size={16} /> Providers
        </h2>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          {(data?.providers ?? []).map((provider) => {
            const status = STATUS_STYLES[provider.status];
            return (
              <div key={provider.id} style={{ ...cardStyle, flex: "1 1 230px", minWidth: 220 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <strong style={{ fontSize: 14 }}>{provider.label}</strong>
                  <span
                    style={{
                      fontSize: 11.5,
                      color: status.color,
                      border: `1px solid ${status.color}`,
                      borderRadius: 999,
                      padding: "2px 9px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {status.label}
                  </span>
                </div>
                <div style={{ fontSize: 12, opacity: 0.7, marginTop: 8 }}>
                  {provider.models.length} registered model{provider.models.length === 1 ? "" : "s"}
                  {provider.status === "missing_config" ? " · no API key configured server-side" : ""}
                  {provider.status === "disabled" ? " · all models disabled in the registry" : ""}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                  {provider.models.map((model) => (
                    <span
                      key={model.id}
                      style={{
                        fontSize: 11.5,
                        padding: "3px 8px",
                        borderRadius: 6,
                        background: model.tasks.conversation ? "rgba(34,197,94,0.14)" : "rgba(255,255,255,0.06)",
                        border: `1px solid ${model.tasks.conversation ? "rgba(34,197,94,0.4)" : "rgba(255,255,255,0.1)"}`,
                      }}
                      title={
                        model.enabled
                          ? model.tasks.conversation
                            ? "Eligible for conversation (chat and calls)"
                            : "Not eligible for conversation — the gateway will not run it on chats or calls"
                          : "Disabled in the registry"
                      }
                    >
                      {model.label}
                      {model.cost === "paid" ? " · paid" : ""}
                      {model.tasks.conversation ? " ✓" : " ✗"}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        {data?.note && <div style={{ fontSize: 12, opacity: 0.6, marginTop: 8 }}>{data.note}</div>}
      </section>

      {/* Assignment */}
      <section style={{ marginTop: 22 }}>
        <h2 style={{ fontSize: 15, display: "flex", gap: 8, alignItems: "center" }}>
          <Save size={16} /> Primary model
        </h2>
        <div style={{ ...cardStyle }}>
          <div style={{ fontSize: 13, lineHeight: 1.7 }}>
            <div>
              <span style={{ opacity: 0.65 }}>Current: </span>
              {data?.assignment.preferred
                ? `${data.assignment.preferred.provider} — ${
                    allModels.find((m) => m.id === data.assignment.preferred?.id)?.label ?? data.assignment.preferred.id
                  }`
                : "none saved — the free fallback chain runs"}
            </div>
            <div>
              <span style={{ opacity: 0.65 }}>Last known good: </span>
              {data?.assignment.lastKnownGood
                ? `${data.assignment.lastKnownGood.provider} — ${data.assignment.lastKnownGood.id}`
                : "none yet"}
            </div>
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 12, alignItems: "flex-end" }}>
            <label style={{ flex: "1 1 240px", minWidth: 220 }}>
              <span style={labelStyle}>Set primary (conversation-eligible models only)</span>
              <select
                className="input"
                id="primary-model"
                defaultValue=""
                onChange={(event) => {
                  const [provider, ...rest] = event.target.value.split("::");
                  const id = rest.join("::");
                  if (provider && id) void setPrimary(provider, id);
                  event.target.value = "";
                }}
              >
                <option value="">Choose a model…</option>
                {conversationModels.map((model) => (
                  <option key={`${model.providerId}::${model.id}`} value={`${model.providerId}::${model.id}`}>
                    {model.providerLabel} — {model.label}
                  </option>
                ))}
              </select>
            </label>

            <label
              style={{
                display: "flex",
                gap: 8,
                alignItems: "center",
                fontSize: 13,
                cursor: "pointer",
                paddingBottom: 8,
              }}
              title="Strict mode: run ONLY the selected model. If it cannot answer, you see the failure — never a silent substitution."
            >
              <input
                type="checkbox"
                checked={data?.assignment.strict ?? false}
                disabled={!data?.assignment.preferred || busy !== null}
                onChange={(event) => void setStrict(event.target.checked)}
              />
              <ShieldCheck size={14} /> Strict mode (selected model only, no silent fallback)
            </label>

            <button
              className="button"
              onClick={() => void revert()}
              disabled={!data?.assignment.lastKnownGood || busy !== null}
              title="Re-test the last-known-good model and make it primary again"
            >
              <RefreshCw size={14} /> Revert to last-known-good
            </button>
          </div>
          <div style={{ fontSize: 12, opacity: 0.65, marginTop: 10 }}>
            Saving tests the model on the conversation task first — a model that cannot chat with you is refused with
            the reason, so the saved preference always equals the runtime model.
          </div>
        </div>
      </section>

      {/* Playground */}
      <section style={{ marginTop: 22 }}>
        <h2 style={{ fontSize: 15, display: "flex", gap: 8, alignItems: "center" }}>
          <Zap size={16} /> Testing playground — compare two models
        </h2>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          {renderSlot(slotA, setSlotA, "Model A")}
          {renderSlot(slotB, setSlotB, "Model B")}
        </div>
        <div style={{ fontSize: 12, opacity: 0.65, marginTop: 8 }}>
          Tests are real, read-only completions: no tools are attached, so a test can never publish a product, purchase
          inventory, send a payment or modify any record. Results show the actual reply, latency, task and per-task
          support.
        </div>
      </section>

      {/* Usage & reliability — from logged rows only */}
      <section style={{ marginTop: 22 }}>
        <h2 style={{ fontSize: 15, display: "flex", gap: 8, alignItems: "center" }}>
          <Activity size={16} /> Usage &amp; reliability (from logged data)
        </h2>
        {usageError && (
          <div style={{ ...cardStyle, borderColor: "#ef4444", color: "#f87171", fontSize: 13 }}>{usageError}</div>
        )}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
          <input
            className="input"
            type="date"
            style={{ flex: "1 1 140px", minWidth: 130 }}
            value={usageFilters.from}
            onChange={(event) => setUsageFilters({ ...usageFilters, from: event.target.value })}
            title="From date (Lagos log timestamps)"
          />
          <select
            className="input"
            style={{ flex: "1 1 120px", minWidth: 110 }}
            value={usageFilters.provider}
            onChange={(event) => setUsageFilters({ ...usageFilters, provider: event.target.value })}
          >
            <option value="">All providers</option>
            {(data?.providers ?? []).map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))}
          </select>
          <select
            className="input"
            style={{ flex: "1 1 120px", minWidth: 110 }}
            value={usageFilters.task}
            onChange={(event) => setUsageFilters({ ...usageFilters, task: event.target.value })}
          >
            <option value="">All tasks</option>
            {(data?.tasks ?? []).map((task) => (
              <option key={task} value={task}>
                {task}
              </option>
            ))}
          </select>
          <select
            className="input"
            style={{ flex: "1 1 110px", minWidth: 100 }}
            value={usageFilters.outcome}
            onChange={(event) => setUsageFilters({ ...usageFilters, outcome: event.target.value })}
          >
            <option value="">Any outcome</option>
            <option value="ok">Successes</option>
            <option value="failed">Failures</option>
          </select>
        </div>
        {usage && (
          <>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              {[
                { label: "Attempts", value: String(usage.summary.totals.attempts) },
                {
                  label: "Success rate",
                  value: usage.summary.totals.attempts
                    ? `${Math.round((usage.summary.totals.successes / usage.summary.totals.attempts) * 100)}%`
                    : "—",
                },
                { label: "Avg latency", value: `${usage.summary.totals.avg_latency_ms} ms` },
                {
                  label: "Fallbacks",
                  value: usage.summary.totals.fallback_available ? String(usage.summary.totals.fallbacks) : "n/a",
                },
                { label: "Failures", value: String(usage.summary.totals.failures) },
              ].map((stat) => (
                <div key={stat.label} style={{ ...cardStyle, flex: "1 1 130px", minWidth: 120, padding: "10px 12px" }}>
                  <div style={{ fontSize: 11.5, opacity: 0.65 }}>{stat.label}</div>
                  <div style={{ fontSize: 19, fontWeight: 650, marginTop: 2 }}>{stat.value}</div>
                </div>
              ))}
            </div>
            {!usage.summary.totals.fallback_available && (
              <div style={{ fontSize: 12, opacity: 0.7, marginTop: 8 }}>
                Fallback counts are unavailable until the usage-observability migration is applied — shown as n/a, not
                as zero.
              </div>
            )}
            {usage.capped && (
              <div style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>
                Aggregates cover the most recent {usage.scanned} of {usage.exact_total} logged attempts in this range.
              </div>
            )}
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 12 }}>
              <div style={{ ...cardStyle, flex: "1 1 300px", minWidth: 270 }}>
                <strong style={{ fontSize: 13 }}>By model</strong>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, marginTop: 8 }}>
                  <thead>
                    <tr style={{ opacity: 0.6, textAlign: "left" }}>
                      <th style={{ padding: "4px 6px" }}>Model</th>
                      <th style={{ padding: "4px 6px" }}>Try</th>
                      <th style={{ padding: "4px 6px" }}>Fail</th>
                      <th style={{ padding: "4px 6px" }}>Avg</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.summary.by_model.map((row) => (
                      <tr
                        key={`${row.provider}:${row.model}`}
                        style={{ borderTop: "1px solid rgba(255,255,255,0.07)" }}
                      >
                        <td
                          style={{ padding: "5px 6px", wordBreak: "break-word" }}
                          title={row.top_failure ?? undefined}
                        >
                          {row.model}
                        </td>
                        <td style={{ padding: "5px 6px" }}>{row.attempts}</td>
                        <td style={{ padding: "5px 6px", color: row.failures ? "#f87171" : undefined }}>
                          {row.failures}
                        </td>
                        <td style={{ padding: "5px 6px" }}>{row.avg_latency_ms} ms</td>
                      </tr>
                    ))}
                    {usage.summary.by_model.length === 0 && (
                      <tr>
                        <td colSpan={4} style={{ padding: "8px 6px", opacity: 0.65 }}>
                          No logged attempts match these filters.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div style={{ ...cardStyle, flex: "1 1 320px", minWidth: 280 }}>
                <strong style={{ fontSize: 13 }}>Recent activity</strong>
                <div style={{ fontSize: 12, marginTop: 8, display: "grid", gap: 6 }}>
                  {usage.summary.recent.map((row, index) => (
                    <div
                      key={`${row.at}-${index}`}
                      style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}
                    >
                      <span style={{ opacity: 0.6, whiteSpace: "nowrap" }}>
                        {new Date(row.at).toLocaleString("en-GB", { timeZone: "Africa/Lagos" })}
                      </span>
                      <span>{row.task}</span>
                      <span style={{ opacity: 0.85 }}>
                        {row.provider} — {row.model}
                        {row.requested_model && row.requested_model !== row.model
                          ? ` (requested ${row.requested_model})`
                          : ""}
                      </span>
                      <span style={{ color: row.outcome === "ok" ? "#22c55e" : "#f87171" }}>
                        {row.outcome === "ok" ? "ok" : `failed${row.failure ? `: ${row.failure}` : ""}`}
                      </span>
                      <span style={{ opacity: 0.7 }}>{row.latency_ms} ms</span>
                      {row.fallback_used && <span style={{ color: "#f59e0b" }}>fallback</span>}
                    </div>
                  ))}
                  {usage.summary.recent.length === 0 && (
                    <div style={{ opacity: 0.65 }}>No logged attempts match these filters.</div>
                  )}
                </div>
              </div>
            </div>
            {usage.note && <div style={{ fontSize: 12, opacity: 0.6, marginTop: 8 }}>{usage.note}</div>}
          </>
        )}
      </section>

      {/* Capabilities honestly scoped */}
      <section style={{ marginTop: 22 }}>
        <h2 style={{ fontSize: 15, display: "flex", gap: 8, alignItems: "center" }}>
          <Lock size={16} /> Not available from this app
        </h2>
        <div style={{ ...cardStyle, fontSize: 13, lineHeight: 1.7, opacity: 0.85 }}>
          <div>
            <strong>Fine-tuning / training jobs:</strong> unsupported — none of the configured providers exposes a
            fine-tuning job from this application, and no job will ever be shown as started or complete here. Knowledge
            and instruction management live in Zenitsu Settings.
          </div>
          <div>
            <strong>Editing provider API keys:</strong> unsupported by design — keys live in the server&apos;s
            environment (Vercel project settings), are never displayed, and are never written to the database. To change
            a key, update the environment variable in Vercel and redeploy; this page only reports whether one is
            present.
          </div>
        </div>
      </section>
    </main>
  );
}
