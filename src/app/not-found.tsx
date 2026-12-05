import Link from "next/link";
import { SearchX } from "lucide-react";

export default function NotFound() {
  return (
    <main className="error-page">
      <div className="card" style={{ maxWidth: 440 }}>
        <div className="empty-icon" style={{ margin: "0 auto 16px" }}>
          <SearchX size={22} />
        </div>
        <h1 className="font-display">Page not found</h1>
        <p className="helper">That address does not exist in this Admin workspace.</p>
        <div className="actions" style={{ justifyContent: "center", marginTop: 20 }}>
          <Link className="button primary" href="/dashboard">
            Back to dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
