"use client";

import { FormEvent, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { KeyRound, LogOut, RefreshCw, ShieldCheck, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";

export default function AccountPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("");
  const [session, setSession] = useState<Session | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  async function load() {
    if (!SUPABASE_CONFIGURED) return;
    const db = getSupabaseBrowserClient();
    const [
      {
        data: { user },
      },
      {
        data: { session },
      },
    ] = await Promise.all([db.auth.getUser(), db.auth.getSession()]);
    setEmail(user?.email || "");
    const metadata = user?.app_metadata || {};
    setRole(String(metadata.role || metadata.admin_role || (metadata.is_admin === true ? "admin" : "Not assigned")));
    setSession(session);
  }
  useEffect(() => {
    void load();
  }, []);
  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setError("");
    setSuccess("");
    if (password.length < 10 || password !== confirm) {
      setError(password.length < 10 ? "Use at least 10 characters." : "Passwords do not match.");
      return;
    }
    setBusy(true);
    const { error } = await getSupabaseBrowserClient().auth.updateUser({ password });
    if (error) setError(safeError(error));
    else {
      setSuccess("Password updated.");
      setPassword("");
      setConfirm("");
    }
    setBusy(false);
  }
  async function signOutAll() {
    setBusy(true);
    const { error } = await getSupabaseBrowserClient().auth.signOut({ scope: "global" });
    if (error) setError(safeError(error));
    else {
      router.replace("/login");
      router.refresh();
    }
    setBusy(false);
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">ACCOUNT & SECURITY</div>
          <h1>Admin account</h1>
          <p>Review your access and security for this device.</p>
        </div>
        <button className="button ghost" onClick={load}>
          <RefreshCw size={15} />
          Refresh session
        </button>
      </div>
      {error && (
        <div className="notice error" style={{ marginBottom: 15 }}>
          {error}
        </div>
      )}
      {success && (
        <div className="notice success" style={{ marginBottom: 15 }}>
          {success}
        </div>
      )}
      <div className="two-col">
        <div className="stack">
          <section className="card">
            <div className="section-title">
              <h2>Profile & authorization</h2>
              <ShieldCheck size={18} color="#74a4ff" />
            </div>
            <div className="product-cell">
              <div className="avatar">
                <UserRound size={17} />
              </div>
              <div>
                <b>{email || "No account loaded"}</b>
                <div className="tag">Role claim: {role || "—"}</div>
              </div>
            </div>
            <div className="notice" style={{ marginTop: 15 }}>
              <ShieldCheck size={15} />
              <div>
                Role assignment is backend-only. For this release, only admin and super_admin can enter; the planned
                product/order/inventory/support roles are not yet separately permissioned. This screen cannot grant
                itself or another account an admin role.
              </div>
            </div>
          </section>
          <section className="card">
            <div className="section-title">
              <h2>Change password</h2>
              <KeyRound size={17} />
            </div>
            <form onSubmit={changePassword} className="stack">
              <div className="field">
                <label>New password</label>
                <input
                  className="input"
                  type="password"
                  minLength={10}
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Confirm new password</label>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
              </div>
              <button className="button primary" disabled={busy}>
                <KeyRound size={14} />
                {busy ? "Updating…" : "Update password"}
              </button>
            </form>
          </section>
        </div>
        <aside className="stack">
          <section className="card">
            <div className="section-title">
              <h2>Current session</h2>
              <span className="status-badge green">Protected</span>
            </div>
            <div className="stat-line">
              <span>Session</span>
              <b>{session ? "Active" : "Not available"}</b>
            </div>
            <div className="stat-line">
              <span>Expires</span>
              <b>{session?.expires_at ? new Date(session.expires_at * 1000).toLocaleString() : "—"}</b>
            </div>
            <p className="helper" style={{ marginTop: 12 }}>
              Supabase stores the session in cookies that are readable by this browser app, because the browser client
              has to refresh tokens itself; the cookies are not HTTP-only. Admin pages and import requests still verify
              the user on the server, and every privileged read or write is enforced again by database RLS, so a
              tampered cookie cannot grant access.
            </p>
            <button
              className="button danger"
              style={{ marginTop: 15 }}
              onClick={() => void signOutAll()}
              disabled={busy}
            >
              <LogOut size={14} />
              Sign out all sessions
            </button>
          </section>
          <section className="card">
            <div className="section-title">
              <h2>Administrator roles</h2>
            </div>
            <p className="helper">
              Supported role claims: Super Admin, Product Manager, Order Manager, Inventory Manager and Customer
              Support. Grant roles only by updating Supabase Auth <code>app_metadata</code> from a trusted
              backend/project owner workflow.
            </p>
            <div className="notice warn" style={{ marginTop: 13 }}>
              No role editor is provided because browser-based privilege grants would be unsafe.
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}
