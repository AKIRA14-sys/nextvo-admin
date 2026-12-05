"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, MapPin, Plus, RefreshCw, Save, Truck } from "lucide-react";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useToast } from "@/components/Toast";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";

/**
 * Delivery zones.
 *
 * `shipping_zones` is SELECT-only for authenticated and the storefront only exposes rows
 * where `active` is true, so switching a zone off here removes it from checkout
 * immediately. Writes go through nextvo_admin_save_shipping_zone /
 * nextvo_admin_toggle_shipping_zone, both admin-guarded.
 *
 * Checkout requires exactly one active fallback zone per country, so the UI surfaces that
 * rule before the save rather than letting the unique index throw a 23505.
 */

type Zone = {
  id: string;
  slug: string;
  name: string;
  states: string[];
  is_fallback: boolean;
  fee_ngn: number;
  free_shipping_threshold_ngn: number | null;
  estimated_days_min: number | null;
  estimated_days_max: number | null;
  delivery_note: string;
  display_order: number;
  active: boolean;
};

type Draft = {
  name: string;
  states: string;
  is_fallback: boolean;
  fee_ngn: string;
  free_shipping_threshold_ngn: string;
  estimated_days_min: string;
  estimated_days_max: string;
  delivery_note: string;
  display_order: string;
  active: boolean;
};

const NG_STATES = [
  "Abia",
  "Adamawa",
  "Akwa Ibom",
  "Anambra",
  "Bauchi",
  "Bayelsa",
  "Benue",
  "Borno",
  "Cross River",
  "Delta",
  "Ebonyi",
  "Edo",
  "Ekiti",
  "Enugu",
  "FCT",
  "Gombe",
  "Imo",
  "Jigawa",
  "Kaduna",
  "Kano",
  "Katsina",
  "Kebbi",
  "Kogi",
  "Kwara",
  "Lagos",
  "Nasarawa",
  "Niger",
  "Ogun",
  "Ondo",
  "Osun",
  "Oyo",
  "Plateau",
  "Rivers",
  "Sokoto",
  "Taraba",
  "Yobe",
  "Zamfara",
];

function toDraft(zone: Zone): Draft {
  return {
    name: zone.name,
    states: (zone.states ?? []).join(", "),
    is_fallback: zone.is_fallback,
    fee_ngn: String(zone.fee_ngn ?? 0),
    free_shipping_threshold_ngn:
      zone.free_shipping_threshold_ngn === null ? "" : String(zone.free_shipping_threshold_ngn),
    estimated_days_min: zone.estimated_days_min === null ? "" : String(zone.estimated_days_min),
    estimated_days_max: zone.estimated_days_max === null ? "" : String(zone.estimated_days_max),
    delivery_note: zone.delivery_note ?? "",
    display_order: String(zone.display_order ?? 0),
    active: zone.active,
  };
}

function blankDraft(): Draft {
  return {
    name: "",
    states: "",
    is_fallback: false,
    fee_ngn: "2500",
    free_shipping_threshold_ngn: "",
    estimated_days_min: "2",
    estimated_days_max: "3",
    delivery_note: "",
    display_order: "5",
    active: true,
  };
}

/**
 * Splits "Lagos, Ogun" into an array. Accepts any casing the operator types and maps it to
 * the canonical state name so `normalize_ng_state()` matches at checkout.
 */
function parseStates(input: string): string[] {
  const byLower = new Map(NG_STATES.map((state) => [state.toLowerCase(), state]));
  return input
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => byLower.get(part.toLowerCase()) ?? part);
}

export default function ShippingZonesPage() {
  const [zones, setZones] = useState<Zone[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [missingSetup, setMissingSetup] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [creating, setCreating] = useState<Draft | null>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_list_shipping_zones");
      if (rpcError) {
        setMissingSetup(true);
        throw rpcError;
      }
      setZones((data || []) as Zone[]);
      setDrafts({});
      setCreating(null);
    } catch (caught) {
      setError(
        `${safeError(caught)} Apply supabase/migrations/20261205100100_nextvo_control_center_reviews_zones.sql to enable zone editing.`,
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const fallback = zones.find((zone) => zone.active && zone.is_fallback);

  function draftFor(zone: Zone): Draft {
    return drafts[zone.id] ?? toDraft(zone);
  }
  function setDraft(id: string, patch: Partial<Draft>) {
    setDrafts((current) => ({ ...current, [id]: { ...draftFor(zones.find((z) => z.id === id)!), ...patch } }));
  }

  function validate(draft: Draft, existingId?: string): string | null {
    const fee = Number(draft.fee_ngn);
    if (!Number.isFinite(fee) || fee < 0) return "Delivery fee must be a Naira amount of zero or more.";
    if (!draft.name.trim()) return "Give the zone a name.";
    if (draft.free_shipping_threshold_ngn.trim()) {
      const threshold = Number(draft.free_shipping_threshold_ngn);
      if (!Number.isFinite(threshold) || threshold < 0) return "Free-shipping threshold must be zero or more.";
    }
    const min = draft.estimated_days_min.trim() ? Number(draft.estimated_days_min) : null;
    const max = draft.estimated_days_max.trim() ? Number(draft.estimated_days_max) : null;
    if (min !== null && (!Number.isInteger(min) || min < 0)) return "Minimum days must be a whole number.";
    if (max !== null && (!Number.isInteger(max) || max < 0)) return "Maximum days must be a whole number.";
    if (min !== null && max !== null && max < min) return "Maximum days cannot be fewer than the minimum.";
    // Checkout picks one catch-all rate; two active fallbacks make the choice arbitrary.
    if (draft.active && draft.is_fallback) {
      const other = zones.find((zone) => zone.active && zone.is_fallback && zone.id !== existingId);
      if (other) return `"${other.name}" is already the active fallback. Switch it off first.`;
    }
    return null;
  }

  async function save(zone: Zone) {
    const draft = draftFor(zone);
    const invalid = validate(draft, zone.id);
    if (invalid) {
      toast.show(invalid, "error");
      return;
    }
    setBusy(zone.id);
    try {
      const { error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_save_shipping_zone", {
        p_id: zone.id,
        p_name: draft.name,
        p_states: parseStates(draft.states),
        p_is_fallback: draft.is_fallback,
        p_fee_ngn: Number(draft.fee_ngn),
        p_free_shipping_threshold_ngn: draft.free_shipping_threshold_ngn.trim()
          ? Number(draft.free_shipping_threshold_ngn)
          : null,
        p_clear_free_shipping_threshold: !draft.free_shipping_threshold_ngn.trim(),
        p_estimated_days_min: draft.estimated_days_min.trim() ? Number(draft.estimated_days_min) : null,
        p_estimated_days_max: draft.estimated_days_max.trim() ? Number(draft.estimated_days_max) : null,
        p_delivery_note: draft.delivery_note,
        p_display_order: Number(draft.display_order) || 0,
        p_active: draft.active,
      });
      if (rpcError) throw rpcError;
      await load();
      toast.show(`${draft.name} saved.`);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setBusy(null);
    }
  }

  async function toggle(zone: Zone, active: boolean) {
    const invalid = validate({ ...toDraft(zone), active }, zone.id);
    if (active && invalid) {
      toast.show(invalid, "error");
      return;
    }
    setBusy(zone.id);
    try {
      const { error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_toggle_shipping_zone", {
        p_id: zone.id,
        p_active: active,
      });
      if (rpcError) throw rpcError;
      setZones((current) => current.map((item) => (item.id === zone.id ? { ...item, active } : item)));
      toast.show(`${zone.name} ${active ? "enabled" : "switched off"}.`);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    if (!creating) return;
    const invalid = validate(creating);
    if (invalid) {
      toast.show(invalid, "error");
      return;
    }
    setBusy("new");
    try {
      const { error: rpcError } = await getSupabaseBrowserClient().rpc("nextvo_admin_save_shipping_zone", {
        p_id: null,
        p_name: creating.name,
        p_states: parseStates(creating.states),
        p_is_fallback: creating.is_fallback,
        p_fee_ngn: Number(creating.fee_ngn),
        p_free_shipping_threshold_ngn: creating.free_shipping_threshold_ngn.trim()
          ? Number(creating.free_shipping_threshold_ngn)
          : null,
        p_estimated_days_min: creating.estimated_days_min.trim() ? Number(creating.estimated_days_min) : null,
        p_estimated_days_max: creating.estimated_days_max.trim() ? Number(creating.estimated_days_max) : null,
        p_delivery_note: creating.delivery_note,
        p_display_order: Number(creating.display_order) || 0,
        p_active: creating.active,
      });
      if (rpcError) throw rpcError;
      await load();
      toast.show(`${creating.name} created.`);
    } catch (caught) {
      toast.show(safeError(caught), "error");
    } finally {
      setBusy(null);
    }
  }

  const fields = (draft: Draft, onChange: (patch: Partial<Draft>) => void, idPrefix: string) => (
    <>
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${idPrefix}-name`}>Zone name</label>
          <input
            id={`${idPrefix}-name`}
            className="input"
            value={draft.name}
            onChange={(e) => onChange({ name: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-fee`}>Delivery fee (₦)</label>
          <input
            id={`${idPrefix}-fee`}
            className="input"
            inputMode="decimal"
            value={draft.fee_ngn}
            onChange={(e) => onChange({ fee_ngn: e.target.value })}
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-states`}>States covered</label>
        <input
          id={`${idPrefix}-states`}
          className="input"
          placeholder="Oyo, Lagos, Ogun — leave blank for the nationwide catch-all"
          value={draft.states}
          onChange={(e) => onChange({ states: e.target.value })}
        />
        <p className="field-note">Comma separated. Matched against Nigerian state names at checkout.</p>
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${idPrefix}-min`}>Fastest delivery (days)</label>
          <input
            id={`${idPrefix}-min`}
            className="input"
            inputMode="numeric"
            value={draft.estimated_days_min}
            onChange={(e) => onChange({ estimated_days_min: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-max`}>Slowest delivery (days)</label>
          <input
            id={`${idPrefix}-max`}
            className="input"
            inputMode="numeric"
            value={draft.estimated_days_max}
            onChange={(e) => onChange({ estimated_days_max: e.target.value })}
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-threshold`}>Free delivery above (₦, optional)</label>
        <input
          id={`${idPrefix}-threshold`}
          className="input"
          inputMode="decimal"
          placeholder="Leave blank for no free-delivery threshold"
          value={draft.free_shipping_threshold_ngn}
          onChange={(e) => onChange({ free_shipping_threshold_ngn: e.target.value })}
        />
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-note`}>Delivery note</label>
        <input
          id={`${idPrefix}-note`}
          className="input"
          value={draft.delivery_note}
          onChange={(e) => onChange({ delivery_note: e.target.value })}
        />
      </div>
      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${idPrefix}-order`}>Display order</label>
          <input
            id={`${idPrefix}-order`}
            className="input"
            inputMode="numeric"
            value={draft.display_order}
            onChange={(e) => onChange({ display_order: e.target.value })}
          />
        </div>
        <div className="field">
          <label>Catch-all zone</label>
          <ToggleSwitch
            checked={draft.is_fallback}
            onChange={(next) => onChange({ is_fallback: next })}
            label="Use for any state not listed"
            id={`${idPrefix}-fallback`}
          />
        </div>
      </div>
      <ToggleSwitch
        checked={draft.active}
        onChange={(next) => onChange({ active: next })}
        label="Offered at checkout"
        description="Switching off removes this zone from the shop immediately."
        id={`${idPrefix}-active`}
      />
    </>
  );

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">DELIVERY</div>
          <h1>Delivery zones</h1>
          <p>Customer-paid delivery fees by state. Checkout uses the first matching active zone.</p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} /> Reload
          </button>
          <button className="button primary" onClick={() => setCreating(blankDraft())} disabled={Boolean(creating)}>
            <Plus size={15} /> Add zone
          </button>
        </div>
      </div>

      <div className="notice" style={{ marginBottom: 16 }}>
        <Truck size={17} />
        <div>
          {fallback ? (
            <>
              Catch-all currently: <b>{fallback.name}</b> at {formatMoney(fallback.fee_ngn)}.
            </>
          ) : (
            <>No active catch-all zone. Checkout will refuse states that no zone covers.</>
          )}
        </div>
      </div>

      {missingSetup && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <AlertTriangle size={17} />
          <div>
            Apply <code>supabase/migrations/20261205100100_nextvo_control_center_reviews_zones.sql</code> to enable
            delivery zone editing.
          </div>
        </div>
      )}
      {error && !missingSetup && (
        <div className="notice error" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}

      {creating && (
        <section className="card" style={{ marginBottom: 16 }}>
          <div className="section-title">
            <h2>New delivery zone</h2>
            <MapPin size={18} color="#76a2ff" />
          </div>
          {fields(creating, (patch) => setCreating({ ...creating, ...patch }), "new")}
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="button primary small" disabled={busy === "new"} onClick={() => void create()}>
              <Save size={14} /> {busy === "new" ? "Creating…" : "Create zone"}
            </button>
            <button className="button small ghost" onClick={() => setCreating(null)}>
              Cancel
            </button>
          </div>
        </section>
      )}

      {loading ? (
        <p className="helper">Loading delivery zones…</p>
      ) : zones.length === 0 && !missingSetup ? (
        <p className="helper">No delivery zones yet. Add one so checkout can quote a fee.</p>
      ) : (
        zones.map((zone) => {
          const draft = draftFor(zone);
          const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(zone));
          return (
            <section className="card" key={zone.id} style={{ marginBottom: 16 }}>
              <div className="section-title">
                <h2>
                  {zone.name}{" "}
                  <span className={`status-badge ${zone.active ? "green" : "neutral"}`}>
                    {zone.active ? "Live" : "Off"}
                  </span>{" "}
                  {zone.is_fallback && <span className="status-badge amber">Catch-all</span>}
                </h2>
                <span className="tag">{formatMoney(zone.fee_ngn)}</span>
              </div>

              <ToggleSwitch
                checked={zone.active}
                onChange={(next) => void toggle(zone, next)}
                label="Offered at checkout"
                description="Switching off removes this zone from the shop immediately."
                disabled={busy === zone.id}
                id={`zone-active-${zone.id}`}
              />

              {fields(draft, (patch) => setDraft(zone.id, patch), `zone-${zone.id}`)}

              <div className="actions" style={{ marginTop: 12 }}>
                <button
                  className="button primary small"
                  disabled={busy === zone.id || !dirty}
                  onClick={() => void save(zone)}
                >
                  <Save size={14} /> {busy === zone.id ? "Saving…" : "Save zone"}
                </button>
                {dirty && <span className="tag">Unsaved changes</span>}
                <span className="tag">Slug: {zone.slug}</span>
              </div>
            </section>
          );
        })
      )}
      {toast.element}
    </>
  );
}
