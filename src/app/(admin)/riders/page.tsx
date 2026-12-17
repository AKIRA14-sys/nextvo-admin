"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Bike, Check, LoaderCircle, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";

/**
 * Rider management: profiles, assignment and the delivery timeline.
 *
 * Everything runs through the caller's own session — RLS on nextvo_riders and
 * nextvo_delivery_events only lets an admin touch rows whose admin_id equals
 * auth.uid(), so there is no service-role path and no cross-admin leakage here.
 * Riders themselves never sign in to this surface; a rider-facing read API is a
 * separate, deliberately minimal contract (docs/STOREFRONT_CONTRACT.md).
 *
 * Delivery status is recorded append-only in nextvo_delivery_events. Payment status
 * stays on orders.payment_status — the two vocabularies never mix.
 */

// Module-local on purpose: Next.js page files reject extra `export` fields.
const DELIVERY_STATUSES = [
  "awaiting_assignment",
  "assigned",
  "accepted",
  "picked_up",
  "in_transit",
  "delivered",
  "failed",
  "returned",
] as const;
type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

const STATUS_LABELS: Record<DeliveryStatus, string> = {
  awaiting_assignment: "Awaiting assignment",
  assigned: "Assigned",
  accepted: "Accepted",
  picked_up: "Picked up",
  in_transit: "In transit",
  delivered: "Delivered",
  failed: "Failed",
  returned: "Returned",
};

type Rider = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  vehicle_type: string | null;
  vehicle_plate: string | null;
  service_area: string | null;
  available: boolean;
  active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

type DeliveryEvent = {
  id: string;
  status: DeliveryStatus;
  note: string | null;
  created_at: string;
  rider_id: string | null;
  orders: { id: string; tracking_code: string | null; customer_name: string | null } | null;
};

const EMPTY_FORM = {
  name: "",
  phone: "",
  email: "",
  vehicle_type: "",
  vehicle_plate: "",
  service_area: "",
  notes: "",
  available: true,
};

export default function RidersPage() {
  const [rows, setRows] = useState<Rider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [showInactive, setShowInactive] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [historyFor, setHistoryFor] = useState<Rider | null>(null);
  const [history, setHistory] = useState<DeliveryEvent[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const { data, error: queryError } = await getSupabaseBrowserClient()
        .from("nextvo_riders")
        .select(
          "id,name,phone,email,vehicle_type,vehicle_plate,service_area,available,active,notes,created_at,updated_at",
        )
        .order("active", { ascending: false })
        .order("name", { ascending: true })
        .limit(200);
      if (queryError) throw queryError;
      setRows((data ?? []) as Rider[]);
    } catch (caught) {
      setError(`Riders could not be loaded: ${safeError(caught)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return rows.filter((rider) => {
      if (!showInactive && !rider.active) return false;
      if (!needle) return true;
      return [rider.name, rider.phone, rider.email, rider.vehicle_type, rider.vehicle_plate, rider.service_area]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle));
    });
  }, [rows, search, showInactive]);

  function openNew() {
    setForm({ ...EMPTY_FORM });
    setEditingId(null);
    setFormOpen(true);
    setError("");
    setNotice("");
  }

  function openEdit(rider: Rider) {
    setForm({
      name: rider.name,
      phone: rider.phone ?? "",
      email: rider.email ?? "",
      vehicle_type: rider.vehicle_type ?? "",
      vehicle_plate: rider.vehicle_plate ?? "",
      service_area: rider.service_area ?? "",
      notes: rider.notes ?? "",
      available: rider.available,
    });
    setEditingId(rider.id);
    setFormOpen(true);
    setError("");
    setNotice("");
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!SUPABASE_CONFIGURED) return;
    const name = form.name.trim();
    if (name.length < 2) {
      setError("Rider name is required (at least 2 characters).");
      return;
    }
    if (form.email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email.trim())) {
      setError("That email address is not valid.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const client = getSupabaseBrowserClient();
      const payload = {
        name,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        vehicle_type: form.vehicle_type.trim() || null,
        vehicle_plate: form.vehicle_plate.trim() || null,
        service_area: form.service_area.trim() || null,
        notes: form.notes.trim() || null,
        available: form.available,
        updated_at: new Date().toISOString(),
      };
      if (editingId) {
        const { error: updateError } = await client.from("nextvo_riders").update(payload).eq("id", editingId);
        if (updateError) throw updateError;
        setNotice("Rider updated.");
      } else {
        const { data: auth, error: authError } = await client.auth.getUser();
        if (authError || !auth.user) throw new Error("Your session is no longer valid. Sign in again.");
        const { error: insertError } = await client.from("nextvo_riders").insert({
          ...payload,
          admin_id: auth.user.id,
          active: true,
        });
        if (insertError) throw insertError;
        setNotice("Rider added.");
      }
      setFormOpen(false);
      await load();
    } catch (caught) {
      setError(`Rider was not saved: ${safeError(caught)}`);
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(rider: Rider) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { error: updateError } = await getSupabaseBrowserClient()
        .from("nextvo_riders")
        .update({ active: !rider.active, updated_at: new Date().toISOString() })
        .eq("id", rider.id);
      if (updateError) throw updateError;
      setNotice(rider.active ? `${rider.name} deactivated. History is kept.` : `${rider.name} reactivated.`);
      await load();
    } catch (caught) {
      setError(`Status change failed: ${safeError(caught)}`);
    } finally {
      setBusy(false);
    }
  }

  async function openHistory(rider: Rider) {
    setHistoryFor(rider);
    setHistory([]);
    setHistoryLoading(true);
    try {
      const { data, error: queryError } = await getSupabaseBrowserClient()
        .from("nextvo_delivery_events")
        .select("id,status,note,created_at,rider_id,orders(id,tracking_code,customer_name)")
        .eq("rider_id", rider.id)
        .order("created_at", { ascending: false })
        .limit(50);
      if (queryError) throw queryError;
      setHistory((data ?? []) as DeliveryEvent[]);
    } catch (caught) {
      setError(`Delivery history could not be loaded: ${safeError(caught)}`);
      setHistoryFor(null);
    } finally {
      setHistoryLoading(false);
    }
  }

  if (!SUPABASE_CONFIGURED) {
    return <div className="card">Supabase is not configured, so riders cannot be loaded.</div>;
  }

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div className="section-title" style={{ justifyContent: "space-between" }}>
        <h1>Riders</h1>
        <button className="button primary" type="button" onClick={openNew}>
          <Plus size={15} /> Add rider
        </button>
      </div>

      {error && (
        <div className="notice" role="alert">
          {error}
        </div>
      )}
      {!error && notice && <div className="notice">{notice}</div>}

      <div className="card" style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center", flex: "1 1 220px" }}>
            <Search size={15} aria-hidden />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search name, phone, plate, area…"
              aria-label="Search riders"
              style={{ flex: 1, minWidth: 0 }}
            />
          </label>
          <label className="helper" style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={showInactive} onChange={(event) => setShowInactive(event.target.checked)} />
            Show deactivated
          </label>
        </div>

        {loading ? (
          <div className="loading-skeleton" style={{ height: 120 }} />
        ) : filtered.length === 0 ? (
          <div className="empty-state">
            <Bike size={28} aria-hidden />
            <p>
              {rows.length === 0
                ? "No riders yet. Add your first rider to start assigning deliveries."
                : "No riders match this search."}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Contact</th>
                  <th>Vehicle</th>
                  <th>Service area</th>
                  <th>Status</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((rider) => (
                  <tr key={rider.id}>
                    <td data-label="Name">
                      <b>{rider.name}</b>
                    </td>
                    <td data-label="Contact">
                      <div>{rider.phone ?? "—"}</div>
                      {rider.email && <div className="helper">{rider.email}</div>}
                    </td>
                    <td data-label="Vehicle">
                      <div>{rider.vehicle_type ?? "—"}</div>
                      {rider.vehicle_plate && <div className="helper">{rider.vehicle_plate}</div>}
                    </td>
                    <td data-label="Service area">{rider.service_area ?? "—"}</td>
                    <td data-label="Status">
                      <span className={`tag ${rider.active ? (rider.available ? "green" : "amber") : ""}`}>
                        {!rider.active ? "Deactivated" : rider.available ? "Available" : "Unavailable"}
                      </span>
                    </td>
                    <td data-label="Actions">
                      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                        <button className="button ghost" type="button" onClick={() => void openHistory(rider)}>
                          History
                        </button>
                        <button className="button ghost" type="button" onClick={() => openEdit(rider)}>
                          <Pencil size={13} /> Edit
                        </button>
                        <button
                          className="button ghost"
                          type="button"
                          disabled={busy}
                          onClick={() => void toggleActive(rider)}
                          title={rider.active ? "Deactivate (keeps history)" : "Reactivate"}
                        >
                          {rider.active ? <Trash2 size={13} /> : <Check size={13} />}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {formOpen && (
        <form className="card" onSubmit={(event) => void save(event)} style={{ display: "grid", gap: 12 }}>
          <div className="section-title">
            <h2>{editingId ? "Edit rider" : "Add rider"}</h2>
            <button className="button ghost" type="button" onClick={() => setFormOpen(false)} aria-label="Close">
              <X size={15} />
            </button>
          </div>
          <div className="form-grid">
            <label>
              Name *
              <input
                required
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                maxLength={120}
                autoComplete="off"
              />
            </label>
            <label>
              Phone
              <input
                value={form.phone}
                onChange={(event) => setForm({ ...form, phone: event.target.value })}
                maxLength={20}
                inputMode="tel"
                placeholder="+234…"
              />
            </label>
            <label>
              Email
              <input
                value={form.email}
                onChange={(event) => setForm({ ...form, email: event.target.value })}
                maxLength={120}
                inputMode="email"
              />
            </label>
            <label>
              Vehicle type
              <input
                value={form.vehicle_type}
                onChange={(event) => setForm({ ...form, vehicle_type: event.target.value })}
                maxLength={60}
                placeholder="Motorbike, van…"
              />
            </label>
            <label>
              Plate number
              <input
                value={form.vehicle_plate}
                onChange={(event) => setForm({ ...form, vehicle_plate: event.target.value })}
                maxLength={20}
              />
            </label>
            <label>
              Service area
              <input
                value={form.service_area}
                onChange={(event) => setForm({ ...form, service_area: event.target.value })}
                maxLength={120}
                placeholder="Ibadan North, Oluyole…"
              />
            </label>
          </div>
          <label>
            Notes
            <textarea
              value={form.notes}
              onChange={(event) => setForm({ ...form, notes: event.target.value })}
              maxLength={500}
              rows={2}
            />
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={form.available}
              onChange={(event) => setForm({ ...form, available: event.target.checked })}
            />
            Available for new assignments
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <SaveIcon />}
              {saving_label(busy)}
            </button>
            <button className="button ghost" type="button" onClick={() => setFormOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {historyFor && (
        <div className="card" style={{ display: "grid", gap: 10 }}>
          <div className="section-title">
            <h2>Delivery history — {historyFor.name}</h2>
            <button
              className="button ghost"
              type="button"
              onClick={() => setHistoryFor(null)}
              aria-label="Close history"
            >
              <X size={15} />
            </button>
          </div>
          {historyLoading ? (
            <div className="loading-skeleton" style={{ height: 80 }} />
          ) : history.length === 0 ? (
            <div className="helper">No deliveries recorded for this rider yet.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Status</th>
                    <th>Order</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((event) => (
                    <tr key={event.id}>
                      <td data-label="When">{new Date(event.created_at).toLocaleString()}</td>
                      <td data-label="Status">
                        <span className="tag">{STATUS_LABELS[event.status] ?? event.status}</span>
                      </td>
                      <td data-label="Order">{event.orders?.tracking_code ?? event.orders?.id ?? "—"}</td>
                      <td data-label="Note">{event.note ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SaveIcon() {
  return <Check size={15} />;
}

function saving_label(busy: boolean) {
  return busy ? "Saving…" : "Save rider";
}
