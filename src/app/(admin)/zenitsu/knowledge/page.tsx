"use client";

/**
 * Zenitsu Knowledge — Knowledge Base, Teach Zenitsu examples, and the system
 * instruction editor with version history.
 *
 * Everything here is wired to the admin API routes: entries and examples go through
 * /api/zenitsu/knowledge (audit-logged, status-workflow guarded), instructions go
 * through /api/zenitsu/instructions (draft never touches production; publish and
 * rollback are the only live writers on that path) and the existing settings save
 * records a version whenever the live text changes. Only Approved entries reach the
 * model — the conversation imports read-only retrieval and nothing else.
 *
 * Fine-tuning is stated as unsupported: no configured provider exposes a training
 * job from this app, and no job will ever be shown as started or complete here.
 */

import { useCallback, useEffect, useState } from "react";
import { summarizeRevision } from "@/lib/server/zenitsu/knowledge";
import {
  Archive,
  BookOpen,
  CheckCircle2,
  Clock,
  GraduationCap,
  History,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
} from "lucide-react";

type Status = "draft" | "pending_approval" | "approved" | "archived";
type Category =
  | "business_info"
  | "policies"
  | "delivery"
  | "supplier_procedures"
  | "product_management"
  | "customer_service"
  | "returns"
  | "owner_preferences"
  | "ai_instructions"
  | "workflows";

const CATEGORIES: Category[] = [
  "business_info",
  "policies",
  "delivery",
  "supplier_procedures",
  "product_management",
  "customer_service",
  "returns",
  "owner_preferences",
  "ai_instructions",
  "workflows",
];

const STATUS_LABEL: Record<Status, string> = {
  draft: "Draft",
  pending_approval: "Pending approval",
  approved: "Approved",
  archived: "Archived",
};

type KnowledgeItem = {
  id: string;
  category: Category;
  title: string;
  content: string;
  status: Status;
  updated_at: string;
};

type ExampleItem = {
  id: string;
  question: string;
  preferred_answer: string;
  explanation: string;
  category: Category;
  status: Status;
  updated_at: string;
};

type VersionItem = {
  id: string;
  content: string;
  status: "draft" | "published" | "archived";
  created_at: string;
  published_at: string | null;
};

const cardStyle: React.CSSProperties = {
  background: "rgba(255,255,255,0.03)",
  border: "1px solid rgba(255,255,255,0.09)",
  borderRadius: 12,
  padding: "14px 16px",
};

function statusPill(status: Status): React.CSSProperties {
  const color =
    status === "approved"
      ? "#22c55e"
      : status === "pending_approval"
        ? "#f59e0b"
        : status === "archived"
          ? "#94a3b8"
          : "#60a5fa";
  return {
    fontSize: 11.5,
    color,
    border: `1px solid ${color}`,
    borderRadius: 999,
    padding: "1px 8px",
    whiteSpace: "nowrap",
  };
}

export default function ZenitsuKnowledgePage() {
  const [tab, setTab] = useState<"knowledge" | "teach" | "instructions">("knowledge");
  const [items, setItems] = useState<KnowledgeItem[]>([]);
  const [examples, setExamples] = useState<ExampleItem[]>([]);
  const [versions, setVersions] = useState<VersionItem[]>([]);
  const [liveInstructions, setLiveInstructions] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | Status>("");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [draft, setDraft] = useState<{ id?: string; category: Category; title: string; content: string }>({
    category: "business_info",
    title: "",
    content: "",
  });
  const [exampleDraft, setExampleDraft] = useState<{
    id?: string;
    category: Category;
    question: string;
    preferred_answer: string;
    explanation: string;
  }>({ category: "customer_service", question: "", preferred_answer: "", explanation: "" });
  const [instructionText, setInstructionText] = useState("");

  // G3 — revision history viewer (read-only).
  const [revisionsOpen, setRevisionsOpen] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<
    { id: string; title: string; content: string; status: Status; edited_by: string | null; edited_at: string }[] | null
  >(null);
  const [revisionsMe, setRevisionsMe] = useState<{ id: string; email: string | null } | null>(null);

  // G4 — retrieval preview (read-only, no model call).
  const [previewQuery, setPreviewQuery] = useState("");
  const [previewResult, setPreviewResult] = useState<{
    tokens: string[];
    entries: { id: string; category: Category; title: string }[];
    examples: { id: string; question: string }[];
    block: string;
  } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ kind: "knowledge" });
      if (statusFilter) params.set("status", statusFilter);
      if (search.trim()) params.set("q", search.trim());
      const knowledgeRes = await fetch(`/api/zenitsu/knowledge?${params.toString()}`);
      const knowledgePayload = (await knowledgeRes.json().catch(() => ({}))) as {
        items?: KnowledgeItem[];
        error?: string;
      };
      if (!knowledgeRes.ok) throw new Error(knowledgePayload.error || "Could not read knowledge.");
      setItems(knowledgePayload.items ?? []);

      const teachRes = await fetch("/api/zenitsu/knowledge?kind=teach");
      const teachPayload = (await teachRes.json().catch(() => ({}))) as { items?: ExampleItem[]; error?: string };
      if (!teachRes.ok) throw new Error(teachPayload.error || "Could not read examples.");
      setExamples(teachPayload.items ?? []);

      const instructionsRes = await fetch("/api/zenitsu/instructions");
      const instructionsPayload = (await instructionsRes.json().catch(() => ({}))) as {
        versions?: VersionItem[];
        live?: string;
        error?: string;
      };
      if (!instructionsRes.ok) throw new Error(instructionsPayload.error || "Could not read instructions.");
      setVersions(instructionsPayload.versions ?? []);
      setLiveInstructions(instructionsPayload.live ?? "");
      setInstructionText((current) => current || instructionsPayload.live || "");
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load the knowledge base.");
    }
  }, [statusFilter, search]);

  useEffect(() => {
    void load();
  }, [load]);

  const post = useCallback(
    async (body: Record<string, unknown>, successMessage: string) => {
      setBusy(true);
      setNotice(null);
      setError(null);
      try {
        const response = await fetch("/api/zenitsu/knowledge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        if (!response.ok || payload.error) throw new Error(payload.error || "That change failed.");
        setNotice(successMessage);
        await load();
        return true;
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "That change failed.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const postInstructions = useCallback(
    async (body: Record<string, unknown>, successMessage: string) => {
      setBusy(true);
      setNotice(null);
      setError(null);
      try {
        const response = await fetch("/api/zenitsu/instructions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = (await response.json().catch(() => ({}))) as { error?: string; live?: string };
        if (!response.ok || payload.error) throw new Error(payload.error || "That instruction change failed.");
        setNotice(successMessage);
        if (payload.live !== undefined) setLiveInstructions(payload.live);
        await load();
        return true;
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "That instruction change failed.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const openRevisions = useCallback(
    async (id: string) => {
      if (revisionsOpen === id) {
        setRevisionsOpen(null);
        setRevisions(null);
        return;
      }
      setRevisionsOpen(id);
      setRevisions(null);
      setError(null);
      try {
        const response = await fetch("/api/zenitsu/knowledge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "revisions", id }),
        });
        const payload = (await response.json().catch(() => ({}))) as {
          revisions?: typeof revisions;
          me?: string;
          meEmail?: string | null;
          error?: string;
        };
        if (!response.ok || payload.error) throw new Error(payload.error || "Could not read the revision history.");
        setRevisions(payload.revisions ?? []);
        setRevisionsMe({ id: payload.me ?? "", email: payload.meEmail ?? null });
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Could not read the revision history.");
        setRevisionsOpen(null);
      }
    },
    [revisionsOpen],
  );

  const runPreview = useCallback(async () => {
    const message = previewQuery.trim();
    if (!message) return;
    setPreviewBusy(true);
    setError(null);
    setPreviewResult(null);
    try {
      const response = await fetch("/api/zenitsu/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preview", message }),
      });
      const payload = (await response.json().catch(() => ({}))) as typeof previewResult & { error?: string };
      if (!response.ok || payload.error) throw new Error(payload.error || "Could not preview that query.");
      setPreviewResult(payload);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not preview that query.");
    } finally {
      setPreviewBusy(false);
    }
  }, [previewQuery]);

  const transitionButtons = (kind: "knowledge" | "example", item: KnowledgeItem | ExampleItem) => {
    const from = item.status;
    const targets: Status[] =
      from === "draft"
        ? ["pending_approval", "archived"]
        : from === "pending_approval"
          ? ["approved", "draft"]
          : from === "approved"
            ? ["archived", "pending_approval"]
            : ["draft"];
    return targets.map((to) => (
      <button
        key={to}
        className="button"
        style={{ fontSize: 12, padding: "4px 9px" }}
        disabled={busy}
        onClick={() =>
          void post(
            kind === "knowledge"
              ? { action: "transition", id: item.id, status: to }
              : { action: "example_transition", id: item.id, status: to },
            `Moved to ${STATUS_LABEL[to]}.`,
          )
        }
      >
        {to === "approved" ? (
          <CheckCircle2 size={12} />
        ) : to === "archived" ? (
          <Archive size={12} />
        ) : (
          <Send size={12} />
        )}{" "}
        {STATUS_LABEL[to]}
      </button>
    ));
  };

  return (
    <main style={{ padding: "18px 16px 40px", maxWidth: 1000, margin: "0 auto" }}>
      <div style={{ fontSize: 12, opacity: 0.6, marginBottom: 4 }}>Zenitsu → Knowledge</div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <BookOpen size={22} />
        <h1 style={{ fontSize: 21, margin: 0 }}>Teach Zenitsu</h1>
        <button className="button" onClick={() => void load()} style={{ marginLeft: "auto" }}>
          <RefreshCw size={14} /> Reload
        </button>
      </div>
      <p style={{ fontSize: 13, opacity: 0.75, marginTop: 8, lineHeight: 1.6 }}>
        Knowledge Base entries and answer examples are retrieved into conversations only after you Approve them. Drafts
        and pending items never influence the model. Instruction changes are versioned with publish and rollback.
      </p>

      {error && (
        <div style={{ ...cardStyle, borderColor: "#ef4444", color: "#f87171", fontSize: 13, marginTop: 12 }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ ...cardStyle, borderColor: "rgba(255,255,255,0.2)", fontSize: 13, marginTop: 12 }}>{notice}</div>
      )}

      <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
        {(
          [
            ["knowledge", "Knowledge Base", BookOpen],
            ["teach", "Teach Zenitsu", GraduationCap],
            ["instructions", "System instructions", History],
          ] as const
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            className={tab === key ? "button primary" : "button"}
            onClick={() => setTab(key)}
            style={{ display: "inline-flex", gap: 7, alignItems: "center" }}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </div>

      {tab === "knowledge" && (
        <section style={{ marginTop: 16, display: "grid", gap: 14 }}>
          <div style={{ ...cardStyle }}>
            <strong style={{ fontSize: 13.5 }}>{draft.id ? "Edit entry" : "New entry"}</strong>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
              <select
                className="input"
                style={{ flex: "1 1 170px" }}
                value={draft.category}
                onChange={(event) => setDraft({ ...draft, category: event.target.value as Category })}
              >
                {CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {category.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
              <input
                className="input"
                style={{ flex: "2 1 200px" }}
                placeholder="Title (what is this?)"
                maxLength={200}
                value={draft.title}
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              />
            </div>
            <textarea
              className="input"
              rows={4}
              style={{ width: "100%", marginTop: 8, fontSize: 13, resize: "vertical" }}
              placeholder="The knowledge itself — policies, facts, procedures (1-4000 characters)"
              maxLength={4000}
              value={draft.content}
              onChange={(event) => setDraft({ ...draft, content: event.target.value })}
            />
            <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              <button
                className="button primary"
                disabled={busy || !draft.title.trim() || !draft.content.trim()}
                onClick={() =>
                  void post(
                    draft.id
                      ? {
                          action: "update",
                          id: draft.id,
                          category: draft.category,
                          title: draft.title,
                          content: draft.content,
                        }
                      : {
                          action: "create",
                          category: draft.category,
                          title: draft.title,
                          content: draft.content,
                        },
                    draft.id
                      ? "Entry updated (still only affects replies after approval)."
                      : "Draft created — approve it to make it live.",
                  ).then((ok) => {
                    if (ok) setDraft({ category: "business_info", title: "", content: "" });
                  })
                }
              >
                <Plus size={14} /> {draft.id ? "Save changes" : "Create draft"}
              </button>
              {draft.id && (
                <button
                  className="button"
                  onClick={() => setDraft({ category: "business_info", title: "", content: "" })}
                >
                  Cancel edit
                </button>
              )}
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select
              className="input"
              style={{ flex: "1 1 150px" }}
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as "" | Status)}
            >
              <option value="">Approved (default)</option>
              {(Object.keys(STATUS_LABEL) as Status[]).map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABEL[status]}
                </option>
              ))}
            </select>
            <input
              className="input"
              style={{ flex: "2 1 190px" }}
              placeholder="Search title and content…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>

          <div style={cardStyle}>
            <strong style={{ fontSize: 13.5 }}>Test knowledge retrieval</strong>
            <p style={{ fontSize: 11.5, opacity: 0.65, margin: "4px 0 8px" }}>
              The exact approved-knowledge block this question would load — the same retrieval a real reply uses. No
              model call, no invented answer: only what is actually approved and matching.
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input
                className="input"
                style={{ flex: "2 1 220px" }}
                placeholder="e.g. What is your return policy?"
                maxLength={1000}
                value={previewQuery}
                onChange={(event) => setPreviewQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void runPreview();
                }}
              />
              <button
                className="button"
                disabled={previewBusy || !previewQuery.trim()}
                onClick={() => void runPreview()}
              >
                <Send size={13} /> {previewBusy ? "Checking…" : "Preview"}
              </button>
            </div>
            {previewResult && (
              <div style={{ marginTop: 10, display: "grid", gap: 6, fontSize: 12 }}>
                <div style={{ opacity: 0.75 }}>
                  Search tokens:{" "}
                  {previewResult.tokens.length > 0
                    ? previewResult.tokens.join(", ")
                    : "none — needs words of 3+ letters"}
                </div>
                <div style={{ opacity: 0.75 }}>
                  Matching approved entries:{" "}
                  {previewResult.entries.length > 0
                    ? previewResult.entries.map((entry) => entry.title).join(" · ")
                    : "none"}
                </div>
                <div style={{ opacity: 0.75 }}>
                  Matching approved examples:{" "}
                  {previewResult.examples.length > 0 ? `${previewResult.examples.length} matched` : "none"}
                </div>
                <pre
                  style={{
                    ...cardStyle,
                    padding: "10px 12px",
                    fontSize: 11.5,
                    lineHeight: 1.55,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    margin: 0,
                    maxHeight: 260,
                    overflow: "auto",
                  }}
                >
                  {previewResult.block || "Nothing would be injected into the prompt for this query."}
                </pre>
              </div>
            )}
          </div>

          {items.map((item) => (
            <div key={item.id} style={cardStyle}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span style={statusPill(item.status)}>{STATUS_LABEL[item.status]}</span>
                <span style={{ fontSize: 11.5, opacity: 0.6 }}>{item.category.replace(/_/g, " ")}</span>
                <strong style={{ fontSize: 13.5 }}>{item.title}</strong>
                <span style={{ fontSize: 11.5, opacity: 0.5, marginLeft: "auto" }}>
                  {new Date(item.updated_at).toLocaleDateString("en-GB", { timeZone: "Africa/Lagos" })}
                </span>
              </div>
              <p style={{ fontSize: 12.5, opacity: 0.85, lineHeight: 1.6, margin: "8px 0" }}>
                {item.content.length > 400 ? `${item.content.slice(0, 400)}…` : item.content}
              </p>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  className="button"
                  style={{ fontSize: 12, padding: "4px 9px" }}
                  onClick={() => {
                    setDraft({ id: item.id, category: item.category, title: item.title, content: item.content });
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                >
                  <Pencil size={12} /> Edit
                </button>
                <button
                  className="button"
                  style={{ fontSize: 12, padding: "4px 9px" }}
                  onClick={() => void openRevisions(item.id)}
                >
                  <History size={12} /> {revisionsOpen === item.id ? "Hide history" : "History"}
                </button>
                {transitionButtons("knowledge", item)}
              </div>
              {revisionsOpen === item.id && (
                <div style={{ marginTop: 10, borderTop: "1px solid rgba(255,255,255,0.09)", paddingTop: 10 }}>
                  <strong style={{ fontSize: 12.5 }}>Revision history</strong>
                  <p style={{ fontSize: 11.5, opacity: 0.6, margin: "4px 0 8px" }}>
                    Every saved version of this entry, newest first — who changed it, when, and what changed. Editing
                    history is read-only here; changes go through Edit.
                  </p>
                  {revisions === null && <div style={{ fontSize: 12.5, opacity: 0.65 }}>Loading history…</div>}
                  {revisions !== null && revisions.length === 0 && (
                    <div style={{ fontSize: 12.5, opacity: 0.65 }}>No revisions recorded for this entry yet.</div>
                  )}
                  {revisions !== null && revisions.length > 0 && (
                    <div style={{ display: "grid", gap: 8 }}>
                      {revisions.map((revision, index) => {
                        const previous = revisions[index + 1] ?? null;
                        const summary = summarizeRevision(revision, previous);
                        const who =
                          revision.edited_by && revisionsMe && revision.edited_by === revisionsMe.id
                            ? revisionsMe.email
                              ? `You (${revisionsMe.email})`
                              : "You"
                            : revision.edited_by
                              ? `Admin ${revision.edited_by.slice(0, 8)}…`
                              : "Unknown editor";
                        const changes: string[] = [];
                        if (!previous) changes.push("first saved version");
                        else {
                          if (summary.titleChanged) changes.push("title changed");
                          if (summary.contentChanged) {
                            changes.push(
                              `content edited (${summary.fromContentChars} → ${summary.toContentChars} chars)`,
                            );
                          }
                          if (summary.statusChanged) {
                            changes.push(`status ${summary.fromStatus} → ${revision.status}`);
                          }
                          if (changes.length === 0) changes.push("no content change recorded");
                        }
                        return (
                          <div key={revision.id} style={{ ...cardStyle, padding: "10px 12px" }}>
                            <div
                              style={{
                                display: "flex",
                                gap: 8,
                                flexWrap: "wrap",
                                alignItems: "center",
                                fontSize: 11.5,
                              }}
                            >
                              <span style={statusPill(revision.status)}>{STATUS_LABEL[revision.status]}</span>
                              <span style={{ opacity: 0.75 }}>
                                {new Date(revision.edited_at).toLocaleString("en-GB", { timeZone: "Africa/Lagos" })}
                              </span>
                              <span style={{ opacity: 0.75 }}>{who}</span>
                              <span style={{ opacity: 0.55, marginLeft: "auto" }}>{changes.join(" · ")}</span>
                            </div>
                            {summary.titleChanged && (
                              <div style={{ fontSize: 12, marginTop: 6 }}>
                                Title: {previous?.title} → {revision.title}
                              </div>
                            )}
                            <details style={{ fontSize: 12, marginTop: 6 }}>
                              <summary style={{ cursor: "pointer", opacity: 0.8 }}>Content of this version</summary>
                              <p style={{ lineHeight: 1.6, margin: "6px 0", whiteSpace: "pre-wrap" }}>
                                {revision.content}
                              </p>
                              {summary.contentChanged && previous && (
                                <details style={{ marginTop: 4 }}>
                                  <summary style={{ cursor: "pointer", opacity: 0.65 }}>Previous version</summary>
                                  <p
                                    style={{
                                      lineHeight: 1.6,
                                      margin: "6px 0",
                                      whiteSpace: "pre-wrap",
                                      opacity: 0.7,
                                    }}
                                  >
                                    {previous.content}
                                  </p>
                                </details>
                              )}
                            </details>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {items.length === 0 && <div style={{ fontSize: 13, opacity: 0.65 }}>No entries match this filter.</div>}
        </section>
      )}

      {tab === "teach" && (
        <section style={{ marginTop: 16, display: "grid", gap: 14 }}>
          <div style={{ ...cardStyle }}>
            <strong style={{ fontSize: 13.5 }}>{exampleDraft.id ? "Edit example" : "New example"}</strong>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
              <select
                className="input"
                style={{ flex: "1 1 160px" }}
                value={exampleDraft.category}
                onChange={(event) => setExampleDraft({ ...exampleDraft, category: event.target.value as Category })}
              >
                {CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {category.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
              <input
                className="input"
                style={{ flex: "2 1 200px" }}
                placeholder="The question a customer or you would ask"
                maxLength={1000}
                value={exampleDraft.question}
                onChange={(event) => setExampleDraft({ ...exampleDraft, question: event.target.value })}
              />
            </div>
            <textarea
              className="input"
              rows={3}
              style={{ width: "100%", marginTop: 8, fontSize: 13, resize: "vertical" }}
              placeholder="The answer you want Zenitsu to give"
              maxLength={4000}
              value={exampleDraft.preferred_answer}
              onChange={(event) => setExampleDraft({ ...exampleDraft, preferred_answer: event.target.value })}
            />
            <textarea
              className="input"
              rows={2}
              style={{ width: "100%", marginTop: 8, fontSize: 13, resize: "vertical" }}
              placeholder="Why this answer — the rule behind it (used for improvement and regression checks)"
              maxLength={2000}
              value={exampleDraft.explanation}
              onChange={(event) => setExampleDraft({ ...exampleDraft, explanation: event.target.value })}
            />
            <button
              className="button primary"
              style={{ marginTop: 10 }}
              disabled={
                busy ||
                !exampleDraft.question.trim() ||
                !exampleDraft.preferred_answer.trim() ||
                !exampleDraft.explanation.trim()
              }
              onClick={() =>
                void post(
                  exampleDraft.id
                    ? { action: "example_update", id: exampleDraft.id, ...exampleDraft }
                    : { action: "example_create", ...exampleDraft },
                  exampleDraft.id ? "Example updated." : "Example draft created — approve it to make it live.",
                ).then((ok) => {
                  if (ok)
                    setExampleDraft({
                      category: "customer_service",
                      question: "",
                      preferred_answer: "",
                      explanation: "",
                    });
                })
              }
            >
              <Plus size={14} /> {exampleDraft.id ? "Save changes" : "Create draft"}
            </button>
          </div>

          {examples.map((example) => (
            <div key={example.id} style={cardStyle}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span style={statusPill(example.status)}>{STATUS_LABEL[example.status]}</span>
                <strong style={{ fontSize: 13.5 }}>Q: {example.question}</strong>
              </div>
              <p style={{ fontSize: 12.5, margin: "8px 0 4px", lineHeight: 1.6 }}>A: {example.preferred_answer}</p>
              <p style={{ fontSize: 12, opacity: 0.7, margin: 0, lineHeight: 1.6 }}>Why: {example.explanation}</p>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                <button
                  className="button"
                  style={{ fontSize: 12, padding: "4px 9px" }}
                  onClick={() => {
                    setExampleDraft({
                      id: example.id,
                      category: example.category,
                      question: example.question,
                      preferred_answer: example.preferred_answer,
                      explanation: example.explanation,
                    });
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                >
                  <Pencil size={12} /> Edit
                </button>
                {transitionButtons("example", example)}
              </div>
            </div>
          ))}
          {examples.length === 0 && (
            <div style={{ fontSize: 13, opacity: 0.65 }}>No examples yet — teach the first one above.</div>
          )}
        </section>
      )}

      {tab === "instructions" && (
        <section style={{ marginTop: 16, display: "grid", gap: 14 }}>
          <div style={{ ...cardStyle }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13.5 }}>System instructions</strong>
              <span style={{ fontSize: 11.5, opacity: 0.65 }}>live length {liveInstructions.length} / 2000</span>
            </div>
            <p style={{ fontSize: 12.5, opacity: 0.75, lineHeight: 1.6, margin: "8px 0" }}>
              Drafts are saved without changing production. Publishing replaces the live instructions immediately and is
              recorded in history; rollback republishes an earlier version. Customer messages can never change this
              text.
            </p>
            <textarea
              className="input"
              rows={7}
              style={{ width: "100%", fontSize: 13, resize: "vertical" }}
              maxLength={2000}
              value={instructionText}
              onChange={(event) => setInstructionText(event.target.value)}
              placeholder="How Zenitsu should behave — tone, rules, standing preferences (1-2000 characters)"
            />
            <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              <button
                className="button"
                disabled={busy || !instructionText.trim()}
                onClick={() =>
                  void postInstructions(
                    { action: "draft", content: instructionText },
                    "Draft saved — production instructions are unchanged.",
                  )
                }
              >
                <Clock size={14} /> Save as draft
              </button>
              <button
                className="button primary"
                disabled={busy || !instructionText.trim()}
                onClick={() =>
                  void postInstructions(
                    { action: "publish", content: instructionText },
                    "Published — the next message uses these instructions.",
                  )
                }
              >
                <ShieldCheck size={14} /> Publish now
              </button>
            </div>
          </div>

          <div style={cardStyle}>
            <strong style={{ fontSize: 13.5 }}>
              <History size={14} style={{ verticalAlign: -2 }} /> Version history
            </strong>
            <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
              {versions.map((version) => (
                <div
                  key={version.id}
                  style={{
                    border: "1px solid rgba(255,255,255,0.08)",
                    borderRadius: 8,
                    padding: "8px 10px",
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <span
                      style={{
                        ...statusPill(
                          version.status === "published"
                            ? "approved"
                            : version.status === "draft"
                              ? "draft"
                              : "archived",
                        ),
                      }}
                    >
                      {version.status}
                    </span>
                    <span style={{ opacity: 0.6 }}>
                      {new Date(version.created_at).toLocaleString("en-GB", { timeZone: "Africa/Lagos" })}
                    </span>
                    {version.status !== "published" && (
                      <button
                        className="button"
                        style={{ fontSize: 12, padding: "3px 9px", marginLeft: "auto" }}
                        disabled={busy}
                        onClick={() =>
                          void postInstructions(
                            { action: "rollback", versionId: version.id },
                            "Rolled back — this version is now live.",
                          )
                        }
                      >
                        Roll back to this
                      </button>
                    )}
                  </div>
                  <div style={{ opacity: 0.8, marginTop: 6, lineHeight: 1.55 }}>
                    {version.content.length > 220 ? `${version.content.slice(0, 220)}…` : version.content}
                  </div>
                </div>
              ))}
              {versions.length === 0 && <div style={{ opacity: 0.65 }}>No versions recorded yet.</div>}
            </div>
          </div>

          <div style={{ ...cardStyle, fontSize: 12.5, opacity: 0.85, lineHeight: 1.7 }}>
            <strong>Fine-tuning:</strong> unsupported from this app — none of the configured providers exposes a
            training job here, and no job will ever be shown as started or complete. What works: knowledge, examples and
            instructions (this page), which change what Zenitsu knows and how it answers without touching model weights.
          </div>
        </section>
      )}
    </main>
  );
}
