"use client";

import { AlertTriangle, RefreshCw } from "lucide-react";

/**
 * Root error boundary. Without this, any render-time throw dropped a mobile PWA
 * user onto Next's unstyled error screen with no way back into the app.
 */
export default function RootError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="error-page">
      <div className="card" style={{ maxWidth: 460 }}>
        <div className="empty-icon" style={{ margin: "0 auto 16px" }}>
          <AlertTriangle size={22} />
        </div>
        <h1 className="font-display">Something went wrong</h1>
        <p className="helper">
          The page could not be displayed. No catalogue change is implied by this screen
          {error.digest ? ` (reference: ${error.digest})` : ""}.
        </p>
        <div className="actions" style={{ justifyContent: "center", marginTop: 20 }}>
          <button className="button primary" type="button" onClick={reset}>
            <RefreshCw size={15} /> Try again
          </button>
          <a className="button ghost" href="/dashboard">
            Back to dashboard
          </a>
        </div>
      </div>
    </main>
  );
}
