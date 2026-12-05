"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, BadgeCheck, Gift, MapPin, MessageCircle, Package, RefreshCw, Save, Truck } from "lucide-react";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useToast } from "@/components/Toast";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";
import {
  DEFAULT_STOREFRONT_SETTINGS,
  changedSettings,
  promoPercent,
  promoState,
  settingsFromRow,
  validateSettings,
  whatsappLink,
  type StorefrontSettings,
} from "@/lib/storefront-settings";

/**
 * Control Center: everything the storefront reads live from `public.store_settings`.
 *
 * Writes go through `nextvo_admin_update_store_settings`, a definer function that checks
 * nextvo_is_admin() before touching the row. The table itself is SELECT-only for
 * authenticated users, so no shopper can ever write here even with a valid session.
 *
 * Only the changed keys are sent, so one operator saving the Pay-on-Delivery card cannot
 * overwrite another operator's edits to the promo card.
 */

export default function StorefrontSettingsPage() {
  const [form, setForm] = useState<StorefrontSettings>({ ...DEFAULT_STOREFRONT_SETTINGS });
  const [saved, setSaved] = useState<StorefrontSettings>({ ...DEFAULT_STOREFRONT_SETTINGS });
  const [confirmedOrders, setConfirmedOrders] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [missingSetup, setMissingSetup] = useState(false);
  const toast = useToast();

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_storefront_settings");
      if (rpcError) {
        setMissingSetup(true);
        throw rpcError;
      }
      const payload = data as { settings: Record<string, unknown> | null; confirmed_orders: number } | null;
      const next = settingsFromRow(payload?.settings);
      setForm(next);
      setSaved(next);
      setConfirmedOrders(Number(payload?.confirmed_orders ?? 0));
    } catch (caught) {
      setError(
        `${safeError(caught)} Apply supabase/migrations/20261205100000_nextvo_control_center_settings_orders.sql to enable the Control Center.`,
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function set<K extends keyof StorefrontSettings>(key: K, value: StorefrontSettings[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  const issues = validateSettings(form);
  const issueFor = (field: keyof StorefrontSettings) => issues.find((issue) => issue.field === field)?.message;
  const dirty = Object.keys(changedSettings(form, saved)).length > 0;

  async function save() {
    if (issues.length) {
      toast.show(issues[0].message, "error");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const patch = changedSettings(form, saved);
      if (!Object.keys(patch).length) {
        toast.show("Nothing changed.");
        return;
      }
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_update_store_settings", {
        p_settings: patch,
      });
      if (rpcError) throw rpcError;
      const payload = data as { settings: Record<string, unknown> | null; confirmed_orders: number } | null;
      const next = settingsFromRow(payload?.settings);
      setForm(next);
      setSaved(next);
      setConfirmedOrders(Number(payload?.confirmed_orders ?? 0));
      toast.show("Storefront settings saved. The shop picks them up on its next request.");
    } catch (caught) {
      const message = safeError(caught);
      setError(message);
      toast.show(message, "error");
    } finally {
      setSaving(false);
    }
  }

  const promo = promoState(
    form.first_orders_promo_enabled,
    confirmedOrders,
    Number(form.first_orders_promo_limit) || 0,
  );

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">CONTROL CENTER</div>
          <h1>Storefront settings</h1>
          <p>
            Live switches for the shop at{" "}
            <a href="https://nextvo-shop.vercel.app" target="_blank" rel="noreferrer">
              nextvo-shop.vercel.app
            </a>
            . Changes apply on the shop&apos;s next request.
          </p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void load()} disabled={loading || saving}>
            <RefreshCw size={15} /> Reload
          </button>
          <button className="button primary" onClick={() => void save()} disabled={saving || loading || !dirty}>
            <Save size={15} /> {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>

      {!SUPABASE_CONFIGURED && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <AlertTriangle size={17} />
          <div>Connect Supabase to manage the storefront settings.</div>
        </div>
      )}
      {missingSetup && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <AlertTriangle size={17} />
          <div>
            The Control Center SQL is not applied to this database yet. Run{" "}
            <code>supabase/migrations/20261205100000_nextvo_control_center_settings_orders.sql</code>, then reload.
          </div>
        </div>
      )}
      {error && !missingSetup && (
        <div className="notice error" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}
      {dirty && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <Save size={17} />
          <div>You have unsaved changes. The storefront still shows the saved values.</div>
        </div>
      )}

      {loading ? (
        <p className="helper">Loading live settings…</p>
      ) : (
        <div className="two-col">
          <div>
            {/* A. Identity & WhatsApp */}
            <section className="card" style={{ marginBottom: 17 }}>
              <div className="section-title">
                <h2>Store identity &amp; WhatsApp</h2>
                <MessageCircle size={18} color="#76a2ff" />
              </div>
              <div className="field">
                <label>Owner name</label>
                <input className="input" value={form.owner_name} onChange={(e) => set("owner_name", e.target.value)} />
                <p className="field-note">Shown in the Trust, About and Contact sections.</p>
              </div>
              <div className="field">
                <label>Store location / dispatch landmark</label>
                <input
                  className="input"
                  value={form.store_location}
                  onChange={(e) => set("store_location", e.target.value)}
                />
              </div>
              <div className="field">
                <label>WhatsApp number</label>
                <input
                  className="input"
                  value={form.whatsapp_number}
                  onChange={(e) => set("whatsapp_number", e.target.value)}
                />
                <p className="field-note">
                  Powers the floating WhatsApp button, order buttons, receipts and returns.{" "}
                  <a href={whatsappLink(form.whatsapp_number)} target="_blank" rel="noreferrer">
                    Test link
                  </a>
                </p>
              </div>
              <div className="field">
                <label>Working hours</label>
                <input
                  className="input"
                  value={form.working_hours}
                  onChange={(e) => set("working_hours", e.target.value)}
                />
              </div>
            </section>

            {/* B. Pay on delivery */}
            <section className="card" style={{ marginBottom: 17 }}>
              <div className="section-title">
                <h2>Pay on Delivery &amp; commitment fee</h2>
                <Truck size={18} color="#76a2ff" />
              </div>
              <ToggleSwitch
                checked={form.pod_enabled}
                onChange={(value) => set("pod_enabled", value)}
                label="Pay on Delivery enabled"
                description="Master switch. When off, the shop offers Pay Now only, on product pages and at checkout."
              />
              {form.pod_enabled && (
                <>
                  <div className="field">
                    <label>Coverage</label>
                    <div className="pill-row">
                      {(
                        [
                          ["ibadan_only", "Ibadan / Oyo only"],
                          ["nationwide", "All Nigerian states"],
                        ] as const
                      ).map(([value, text]) => (
                        <button
                          key={value}
                          type="button"
                          className={`pill${form.pod_coverage === value ? " active" : ""}`}
                          onClick={() => set("pod_coverage", value)}
                        >
                          {text}
                        </button>
                      ))}
                    </div>
                    <p className="field-note">
                      {form.pod_coverage === "ibadan_only"
                        ? "Only Ibadan / Oyo State buyers can choose Pay on Delivery; everyone else must pay now."
                        : "Every Nigerian state can choose Pay on Delivery."}
                    </p>
                  </div>
                  <div className="form-grid">
                    <div className="field">
                      <label>Commitment fee inside Ibadan (₦)</label>
                      <input
                        className="input"
                        inputMode="decimal"
                        value={form.commitment_fee_ibadan_ngn}
                        onChange={(e) => set("commitment_fee_ibadan_ngn", e.target.value)}
                      />
                      <p className="field-note">
                        {issueFor("commitment_fee_ibadan_ngn") ??
                          "Subtracted from the order total; the rider collects the rest."}
                      </p>
                    </div>
                    <div className="field">
                      <label>Commitment fee outside Ibadan (₦)</label>
                      <input
                        className="input"
                        inputMode="decimal"
                        value={form.commitment_fee_outside_ngn}
                        onChange={(e) => set("commitment_fee_outside_ngn", e.target.value)}
                      />
                      <p className="field-note">
                        {issueFor("commitment_fee_outside_ngn") ?? "Applies to all other states."}
                      </p>
                    </div>
                  </div>
                </>
              )}
              <ToggleSwitch
                checked={form.inspect_before_balance_enabled}
                onChange={(value) => set("inspect_before_balance_enabled", value)}
                label="Inspect package before paying balance"
                description="Shows the guarantee badge at checkout and on the rider QR page."
              />
            </section>

            {/* E. Trust video & returns */}
            <section className="card" style={{ marginBottom: 17 }}>
              <div className="section-title">
                <h2>Trust video &amp; returns</h2>
                <BadgeCheck size={18} color="#76a2ff" />
              </div>
              <ToggleSwitch
                checked={form.pre_dispatch_video_enabled}
                onChange={(value) => set("pre_dispatch_video_enabled", value)}
                label="Offer a pre-dispatch test video"
                description="Lets buyers ask for a 10-second WhatsApp video of the item working and packed before dispatch."
              />
              <div className="form-grid">
                <div className="field">
                  <label>Return window minimum (days)</label>
                  <input
                    className="input"
                    inputMode="numeric"
                    value={form.return_window_days_min}
                    onChange={(e) => set("return_window_days_min", e.target.value)}
                  />
                  <p className="field-note">{issueFor("return_window_days_min") ?? "At least 1 day."}</p>
                </div>
                <div className="field">
                  <label>Return window maximum (days)</label>
                  <input
                    className="input"
                    inputMode="numeric"
                    value={form.return_window_days_max}
                    onChange={(e) => set("return_window_days_max", e.target.value)}
                  />
                  <p className="field-note">
                    {issueFor("return_window_days_max") ?? "Cannot be shorter than the minimum."}
                  </p>
                </div>
              </div>
              <div className="field">
                <label>Return policy summary</label>
                <textarea
                  className="input"
                  rows={4}
                  value={form.return_policy_summary}
                  onChange={(e) => set("return_policy_summary", e.target.value)}
                />
                <p className="field-note">Shown on product and Returns pages, in plain English.</p>
              </div>
            </section>
          </div>

          <div>
            {/* C. Promo */}
            <section className="card" style={{ marginBottom: 17 }}>
              <div className="section-title">
                <h2>First-orders promo</h2>
                <Gift size={18} color="#76a2ff" />
              </div>

              <div className="promo-meter">
                <div className="promo-meter-bar">
                  <span
                    className={`promo-meter-fill${promo.exhausted ? " done" : ""}`}
                    style={{ width: `${promoPercent(promo)}%` }}
                  />
                </div>
                <b>{promo.label}</b>
                <p className="field-note">
                  Counted from live orders with payment status <code>commitment_paid</code> or <code>paid</code>.
                </p>
              </div>

              <ToggleSwitch
                checked={form.first_orders_promo_enabled}
                onChange={(value) => set("first_orders_promo_enabled", value)}
                label="First-N orders promo"
                description="Switches the promo banner, free delivery and gift perks on or off instantly."
              />
              <div className="field">
                <label>Promo order limit</label>
                <input
                  className="input"
                  inputMode="numeric"
                  value={form.first_orders_promo_limit}
                  onChange={(e) => set("first_orders_promo_limit", e.target.value)}
                />
                <p className="field-note">
                  {issueFor("first_orders_promo_limit") ??
                    `Promo stops automatically at this many paid orders. Currently ${confirmedOrders} counted — raise it to ${confirmedOrders + 10} to extend.`}
                </p>
              </div>
              <ToggleSwitch
                checked={form.first_orders_free_ibadan_delivery}
                onChange={(value) => set("first_orders_free_ibadan_delivery", value)}
                label="Free delivery inside Ibadan during the promo"
                description="Ibadan orders pay ₦0 delivery while the promo is active. Outside Ibadan still pays normal shipping."
              />
              <div className="field">
                <label>Bonus gift label</label>
                <input
                  className="input"
                  value={form.first_orders_gift_label}
                  onChange={(e) => set("first_orders_gift_label", e.target.value)}
                  placeholder="Free Type-C Cable Gift"
                />
                <p className="field-note">
                  Shown on the banner, checkout and receipt — and on the packer alert. Leave blank to disable gift text.
                </p>
              </div>
            </section>

            {/* D. Delivery promise */}
            <section className="card">
              <div className="section-title">
                <h2>Ibadan dispatch &amp; delivery copy</h2>
                <MapPin size={18} color="#76a2ff" />
              </div>
              <div className="field">
                <label>Standard Ibadan delivery fee (₦)</label>
                <input
                  className="input"
                  inputMode="decimal"
                  value={form.ibadan_delivery_fee_ngn}
                  onChange={(e) => set("ibadan_delivery_fee_ngn", e.target.value)}
                />
                <p className="field-note">
                  {issueFor("ibadan_delivery_fee_ngn") ?? "Used once the First-N promo ends or is switched off."}
                </p>
              </div>
              <div className="field">
                <label>Same-day cutoff hour</label>
                <input
                  className="input"
                  inputMode="numeric"
                  value={form.ibadan_cutoff_hour}
                  onChange={(e) => set("ibadan_cutoff_hour", e.target.value)}
                />
                <p className="field-note">
                  {issueFor("ibadan_cutoff_hour") ??
                    `24-hour clock, 0–23. ${form.ibadan_cutoff_hour || "—"}:00 means orders after ${form.ibadan_cutoff_hour || "—"}:00 arrive next day.`}
                </p>
              </div>
              <div className="field">
                <label>Ibadan same-day note</label>
                <textarea
                  className="input"
                  rows={2}
                  value={form.ibadan_same_day_note}
                  onChange={(e) => set("ibadan_same_day_note", e.target.value)}
                />
              </div>
              <div className="field">
                <label>Outside-Ibadan delivery note</label>
                <textarea
                  className="input"
                  rows={2}
                  value={form.outside_ibadan_delivery_note}
                  onChange={(e) => set("outside_ibadan_delivery_note", e.target.value)}
                />
              </div>
            </section>

            <section className="card" style={{ marginTop: 17 }}>
              <div className="section-title">
                <h2>Related</h2>
                <Package size={18} color="#76a2ff" />
              </div>
              <p className="helper">These live on their own screens because they are lists, not single values.</p>
              <div className="actions">
                <Link className="button small" href="/shipping-zones">
                  Delivery zones
                </Link>
                <Link className="button small" href="/reviews">
                  Customer reviews
                </Link>
              </div>
            </section>
          </div>
        </div>
      )}
      {toast.element}
    </>
  );
}
