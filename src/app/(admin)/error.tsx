"use client";

import { AlertTriangle } from "lucide-react";

/**
 * Admin-area boundary. Keeps the shell's styling and offers a retry, so a failed
 * data fetch inside one page does not strand the operator without navigation.
 */
export default function AdminError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <section className="card" style={{ maxWidth: 560 }}>
      <div className="section-title">
        <h2>This page could not load</h2>
        <span className="status-badge red">Error</span>
      </div>
      <div className="notice error" style={{ marginBottom: 16 }}>
        <AlertTriangle size={16} />
        <div>
          {error.message ? error.message.slice(0, 260) : "The request could not be completed."}
          {error.digest ? ` Reference: ${error.digest}.` : ""}
        </div>
      </div>
      <p className="helper">
        Retry is safe: these views only read data, and any save shows its own confirmation before you rely on it.
      </p>
      <div className="actions" style={{ marginTop: 16 }}>
        <button className="button primary" type="button" onClick={reset}>
          Retry
        </button>
        <a className="button ghost" href="/dashboard">
          Dashboard
        </a>
      </div>
    </section>
  );
}
