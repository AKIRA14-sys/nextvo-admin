"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw, RotateCcw, Save, Star, UserCheck } from "lucide-react";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useToast } from "@/components/Toast";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";

/**
 * Honest reviews manager.
 *
 * `public.store_reviews` is SELECT-only for authenticated users, so every write goes
 * through nextvo_admin_save_review / nextvo_admin_reset_review, both of which check
 * nextvo_is_admin() first.
 *
 * The table ships with five clearly-labelled placeholder slots and no invented buyers.
 * The UI preserves that: a slot marked "Real buyer review" refuses to save while its text
 * still begins with a bracket, so placeholder copy can never be published as a testimonial.
 */

type Review = {
  id: string;
  slot_number: number;
  is_placeholder: boolean;
  customer_name: string;
  customer_location: string;
  customer_photo_url: string | null;
  rating: number;
  review_text: string;
  verified_purchase: boolean;
  active: boolean;
};

export default function ReviewsPage() {
  const [rows, setRows] = useState<Review[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [missingSetup, setMissingSetup] = useState(false);
  const [drafts, setDrafts] = useState<Record<number, Partial<Review>>>({});
  const toast = useToast();

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_list_reviews");
      if (rpcError) {
        setMissingSetup(true);
        throw rpcError;
      }
      setRows((data || []) as Review[]);
      setDrafts({});
    } catch (caught) {
      setError(
        `${safeError(caught)} Apply supabase/migrations/20261205100100_nextvo_control_center_reviews_zones.sql to enable review editing.`,
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function draft(slot: number): Partial<Review> {
    return drafts[slot] ?? {};
  }
  function value<K extends keyof Review>(row: Review, key: K): Review[K] {
    const patch = draft(row.slot_number);
    return (key in patch ? patch[key] : row[key]) as Review[K];
  }
  function setDraft(slot: number, patch: Partial<Review>) {
    setDrafts((current) => ({ ...current, [slot]: { ...current[slot], ...patch } }));
  }

  async function saveSlot(row: Review, extra: Partial<Review> = {}) {
    const patch = { ...draft(row.slot_number), ...extra };
    const isPlaceholder = "is_placeholder" in patch ? Boolean(patch.is_placeholder) : row.is_placeholder;
    const name = (patch.customer_name ?? row.customer_name).trim();
    const text = (patch.review_text ?? row.review_text).trim();

    // Mirrors the SQL guard. Checking here means the operator sees which field is wrong
    // instead of a bare exception from Postgres.
    if (!isPlaceholder && (name.startsWith("[") || text.startsWith("["))) {
      toast.show("Replace the placeholder text before marking this a real buyer review.", "error");
      return;
    }

    setBusy(row.slot_number);
    setError("");
    try {
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_save_review", {
        p_slot_number: row.slot_number,
        p_active: "active" in patch ? patch.active : null,
        p_is_placeholder: "is_placeholder" in patch ? patch.is_placeholder : null,
        p_customer_name: patch.customer_name ?? null,
        p_customer_location: patch.customer_location ?? null,
        p_customer_photo_url: "customer_photo_url" in patch ? (patch.customer_photo_url ?? "") : null,
        p_rating: patch.rating ?? null,
        p_review_text: patch.review_text ?? null,
        p_verified_purchase: "verified_purchase" in patch ? patch.verified_purchase : null,
      });
      if (rpcError) throw rpcError;
      const saved = data as Review;
      setRows((current) => current.map((item) => (item.slot_number === saved.slot_number ? saved : item)));
      setDrafts((current) => {
        const next = { ...current };
        delete next[row.slot_number];
        return next;
      });
      toast.show(`Slot ${row.slot_number} saved.`);
    } catch (caught) {
      const message = safeError(caught);
      setError(message);
      toast.show(message, "error");
    } finally {
      setBusy(null);
    }
  }

  async function resetSlot(row: Review) {
    if (
      !window.confirm(`Reset slot ${row.slot_number} back to an honest placeholder? The current text will be cleared.`)
    ) {
      return;
    }
    setBusy(row.slot_number);
    try {
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_reset_review", {
        p_slot_number: row.slot_number,
      });
      if (rpcError) throw rpcError;
      const saved = data as Review;
      setRows((current) => current.map((item) => (item.slot_number === saved.slot_number ? saved : item)));
      setDrafts((current) => {
        const next = { ...current };
        delete next[row.slot_number];
        return next;
      });
      toast.show(`Slot ${row.slot_number} reset to placeholder.`);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setBusy(null);
    }
  }

  const live = rows.filter((row) => !row.is_placeholder && row.active).length;

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">SOCIAL PROOF</div>
          <h1>Customer reviews</h1>
          <p>Show real buyer feedback — or keep an honest placeholder. Never a made-up testimonial.</p>
        </div>
        <button className="button ghost" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} /> Reload
        </button>
      </div>

      <div className="notice" style={{ marginBottom: 16 }}>
        <UserCheck size={17} />
        <div>
          <b>{live}</b> real review{live === 1 ? "" : "s"} currently visible on the shop. Placeholder slots stay visibly
          unfilled until you replace them with a real buyer&apos;s own words.
        </div>
      </div>

      {missingSetup && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <AlertTriangle size={17} />
          <div>
            Apply <code>supabase/migrations/20261205100100_nextvo_control_center_reviews_zones.sql</code> to enable
            review editing.
          </div>
        </div>
      )}
      {error && !missingSetup && (
        <div className="notice error" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}

      {loading ? (
        <p className="helper">Loading review slots…</p>
      ) : (
        rows.map((row) => {
          const editing = Object.keys(draft(row.slot_number)).length > 0;
          const isPlaceholder = value(row, "is_placeholder");
          return (
            <section className="card" key={row.id} style={{ marginBottom: 16 }}>
              <div className="section-title">
                <h2>
                  Slot {row.slot_number}{" "}
                  <span className={`status-badge ${row.active ? "green" : "neutral"}`}>
                    {row.active ? "Visible" : "Hidden"}
                  </span>{" "}
                  <span className={`status-badge ${row.is_placeholder ? "amber" : "green"}`}>
                    {row.is_placeholder ? "Placeholder" : "Real buyer review"}
                  </span>
                </h2>
                {editing && <span className="tag">Unsaved changes</span>}
              </div>

              <ToggleSwitch
                checked={value(row, "active")}
                onChange={(next) => void saveSlot(row, { active: next })}
                label="Visible on the storefront"
                description="Hide a card without deleting what it says."
                disabled={busy === row.slot_number}
              />

              <div className="field">
                <label>Slot type</label>
                <div className="pill-row">
                  <button
                    type="button"
                    className={`pill${isPlaceholder ? " active" : ""}`}
                    onClick={() => setDraft(row.slot_number, { is_placeholder: true })}
                  >
                    Honest placeholder slot
                  </button>
                  <button
                    type="button"
                    className={`pill${!isPlaceholder ? " active" : ""}`}
                    onClick={() => setDraft(row.slot_number, { is_placeholder: false })}
                  >
                    Real buyer review
                  </button>
                </div>
              </div>

              {!isPlaceholder && (
                <div className="form-grid">
                  <div className="field">
                    <label>Customer name</label>
                    <input
                      className="input"
                      value={value(row, "customer_name")}
                      onChange={(e) => setDraft(row.slot_number, { customer_name: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Location</label>
                    <input
                      className="input"
                      placeholder="Bodija, Ibadan"
                      value={value(row, "customer_location")}
                      onChange={(e) => setDraft(row.slot_number, { customer_location: e.target.value })}
                    />
                  </div>
                </div>
              )}

              <div className="field">
                <label>Star rating</label>
                <div className="actions">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      type="button"
                      className={`button small${value(row, "rating") === star ? " primary" : " ghost"}`}
                      aria-label={`${star} star${star === 1 ? "" : "s"}`}
                      onClick={() => setDraft(row.slot_number, { rating: star })}
                    >
                      <Star size={14} fill={value(row, "rating") >= star ? "currentColor" : "none"} />
                    </button>
                  ))}
                  <span className="tag">{value(row, "rating")} / 5</span>
                </div>
              </div>

              <div className="field">
                <label>Review text</label>
                <textarea
                  className="input"
                  rows={3}
                  value={value(row, "review_text")}
                  onChange={(e) => setDraft(row.slot_number, { review_text: e.target.value })}
                />
                <p className="field-note">Use the buyer&apos;s own words. Do not paraphrase or embellish.</p>
              </div>

              <div className="field">
                <label>Customer photo URL (optional)</label>
                <input
                  className="input"
                  placeholder="https://…"
                  value={value(row, "customer_photo_url") ?? ""}
                  onChange={(e) => setDraft(row.slot_number, { customer_photo_url: e.target.value })}
                />
                <p className="field-note">Optional. Paste an image link; nothing is uploaded from here.</p>
              </div>

              <ToggleSwitch
                checked={value(row, "verified_purchase")}
                onChange={(next) => setDraft(row.slot_number, { verified_purchase: next })}
                label="Verified purchase"
                description="Only tick this when the order is genuinely in the system for this buyer."
              />

              <div className="actions" style={{ marginTop: 12 }}>
                <button
                  className="button primary small"
                  disabled={busy === row.slot_number || !editing}
                  onClick={() => void saveSlot(row)}
                >
                  <Save size={14} /> {busy === row.slot_number ? "Saving…" : "Save slot"}
                </button>
                <button
                  className="button small ghost"
                  disabled={busy === row.slot_number}
                  onClick={() => void resetSlot(row)}
                >
                  <RotateCcw size={14} /> Reset to placeholder
                </button>
              </div>
            </section>
          );
        })
      )}
      {toast.element}
    </>
  );
}
