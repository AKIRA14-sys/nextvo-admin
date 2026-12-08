"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Download, Loader2, PhoneCall, Search } from "lucide-react";

/**
 * Past calls.
 *
 * Calls are conversations about money and suppliers, so this page is where the owner goes
 * to check what was actually said. Two decisions follow from that:
 *
 * - The transcript is searchable by content, not just listed. "Which call did we discuss
 *   the blender supplier" is the question; a list of timestamps does not answer it.
 * - Every call can be exported as a file. The owner's own words should not be reachable
 *   only through an interface we control.
 *
 * Scoping is the database's, not the browser's: `nextvo_call_history` filters on auth.uid()
 * inside Postgres. If this page had a bug, it would show too few calls, never too many.
 */

type CallRow = {
  id: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  endedReason: string | null;
  note: string | null;
  turnCount: number;
  openingLine: string | null;
};

const STATUS_COLOUR: Record<string, string> = {
  ended: "#7aa2f7",
  active: "#73d13d",
  connecting: "#f0b443",
  failed: "#f0616d",
};

function when(iso: string): string {
  // Lagos is the reporting timezone for the whole admin, so calls are shown there too.
  return new Intl.DateTimeFormat("en-NG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Lagos",
  }).format(new Date(iso));
}

function duration(row: CallRow): string {
  if (!row.endedAt) return "in progress";
  const seconds = Math.max(0, Math.round((new Date(row.endedAt).getTime() - new Date(row.startedAt).getTime()) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export default function CallHistoryPage() {
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [noteDraft, setNoteDraft] = useState<Record<string, string>>({});

  const load = useCallback(async (search: string, nextOffset: number) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ limit: "30", offset: String(nextOffset) });
      if (search) params.set("q", search);
      const response = await fetch(`/api/zenitsu/call/history?${params}`, { cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(body.error ?? "Call history could not be loaded.");
        return;
      }
      setCalls((current) => (nextOffset === 0 ? body.calls : [...current, ...body.calls]));
      setHasMore(Boolean(body.hasMore));
      setOffset(nextOffset);
    } catch {
      setError("The server could not be reached.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load("", 0);
  }, [load]);

  const search = () => {
    setSubmitted(query.trim());
    void load(query.trim(), 0);
  };

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">ZENITSU</div>
          <h1>Past calls</h1>
          <p>Everything you said, in the words it was said. Scoped to your account alone.</p>
        </div>
        <Link className="button" href="/zenitsu/call">
          <ArrowLeft size={16} /> Back to call
        </Link>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            className="input"
            style={{ flex: "1 1 260px" }}
            placeholder="Search what was said — e.g. blender supplier"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") search();
            }}
            aria-label="Search call transcripts"
          />
          <button className="button" onClick={search} disabled={loading}>
            <Search size={15} /> Search
          </button>
        </div>
        {submitted && (
          <p style={{ margin: "10px 0 0" }}>
            Showing calls mentioning “{submitted}”.{" "}
            <button
              className="button"
              style={{ padding: "2px 10px", fontSize: 12 }}
              onClick={() => {
                setQuery("");
                setSubmitted("");
                void load("", 0);
              }}
            >
              Clear
            </button>
          </p>
        )}
      </div>

      {error && (
        <div className="card" style={{ marginBottom: 16, color: "#f0616d" }}>
          {error}
        </div>
      )}

      {loading && calls.length === 0 && (
        <div className="card">
          <Loader2 size={16} className="spin" /> Loading calls…
        </div>
      )}

      {!loading && calls.length === 0 && !error && (
        <div className="card">
          <p style={{ margin: 0 }}>
            {submitted ? "No call mentioned that." : "No calls yet."}{" "}
            {!submitted && (
              <Link href="/zenitsu/call">
                <PhoneCall size={13} style={{ verticalAlign: "-2px" }} /> Start one
              </Link>
            )}
          </p>
        </div>
      )}

      <div style={{ display: "grid", gap: 12 }}>
        {calls.map((call) => (
          <div className="card" key={call.id}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
              <div>
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <span className="pill" style={{ color: STATUS_COLOUR[call.status] ?? undefined }}>
                    {call.status}
                  </span>
                  <span>{when(call.startedAt)}</span>
                  <span style={{ opacity: 0.7 }}>{duration(call)}</span>
                  <span style={{ opacity: 0.7 }}>
                    {call.turnCount} {call.turnCount === 1 ? "turn" : "turns"}
                  </span>
                  {call.endedReason && <span style={{ opacity: 0.7 }}>ended: {call.endedReason}</span>}
                </div>
                {call.openingLine ? (
                  <p style={{ margin: "8px 0 0", opacity: 0.9 }}>“{call.openingLine}”</p>
                ) : (
                  <p style={{ margin: "8px 0 0", opacity: 0.5 }}>
                    No transcript — the call ended before anything was said.
                  </p>
                )}
              </div>
              <a className="button" href={`/api/zenitsu/call/history/export?id=${call.id}`} download>
                <Download size={15} /> Export
              </a>
            </div>

            <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input
                className="input"
                style={{ flex: "1 1 240px" }}
                placeholder="Add a note — what this call was about"
                value={noteDraft[call.id] ?? call.note ?? ""}
                onChange={(event) => setNoteDraft((current) => ({ ...current, [call.id]: event.target.value }))}
                aria-label="Call note"
              />
              <button
                className="button"
                disabled={(noteDraft[call.id] ?? call.note ?? "").length > 1000}
                onClick={async () => {
                  const note = noteDraft[call.id] ?? call.note ?? "";
                  const { getSupabaseBrowserClient } = await import("@/lib/supabase/browser");
                  const { error: saveError } = await getSupabaseBrowserClient()
                    .from("nextvo_call_sessions")
                    .update({ note })
                    .eq("id", call.id);
                  if (saveError) {
                    setError("The note was not saved.");
                    return;
                  }
                  setCalls((current) => current.map((row) => (row.id === call.id ? { ...row, note } : row)));
                }}
              >
                Save note
              </button>
            </div>
          </div>
        ))}
      </div>

      {hasMore && (
        <div style={{ marginTop: 16, textAlign: "center" }}>
          <button className="button" disabled={loading} onClick={() => void load(submitted, offset + 30)}>
            {loading ? <Loader2 size={15} className="spin" /> : null} Load more
          </button>
        </div>
      )}
    </>
  );
}
