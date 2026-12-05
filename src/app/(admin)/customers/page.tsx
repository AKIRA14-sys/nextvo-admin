"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw, Search, Users } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";

type Customer = { id: string; email: string | null; full_name: string; phone: string | null; created_at: string };
type CustomerOrder = {
  id: string;
  tracking_code: string;
  status: string;
  payment_status: string;
  total_amount_ngn: number;
  created_at: string;
};
type CustomerAddress = {
  id: string;
  recipient_name: string;
  phone: string;
  address_line_1: string;
  address_line_2: string;
  city: string;
  state_region: string;
  postal_code: string;
  country_code: string;
  is_default: boolean;
};
const PAGE_SIZE = 50;
export default function CustomersPage() {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [rows, setRows] = useState<Customer[]>([]);
  const [selected, setSelected] = useState<Customer | null>(null);
  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [error, setError] = useState("");
  const detailRequest = useRef(0);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      if (!SUPABASE_CONFIGURED) {
        setLoading(false);
        setRows([]);
        return;
      }
      setLoading(true);
      setError("");
      try {
        const { data, error } = await getSupabaseBrowserClient().rpc("nextvo_admin_list_customers", {
          p_query: query.trim() || null,
          p_limit: PAGE_SIZE,
          p_offset: page * PAGE_SIZE,
        });
        if (!active) return;
        if (error) {
          setError(`${safeError(error)} Apply the admin SQL setup to enable the guarded customer directory.`);
          setRows([]);
        } else setRows((data || []) as Customer[]);
      } catch (e) {
        if (active) {
          setRows([]);
          setError(`${safeError(e)} Apply the admin SQL setup to enable the guarded customer directory.`);
        }
      }
      if (active) setLoading(false);
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, page, reload]);
  function changeQuery(value: string) {
    setQuery(value);
    setPage(0);
  }
  async function open(c: Customer) {
    const request = ++detailRequest.current;
    setSelected(c);
    setOrders([]);
    setAddresses([]);
    setDetailError("");
    setDetailLoading(true);
    try {
      const db = getSupabaseBrowserClient();
      const [o, a] = await Promise.all([
        db
          .from("orders")
          .select("id,tracking_code,status,payment_status,total_amount_ngn,created_at")
          .eq("user_id", c.id)
          .order("created_at", { ascending: false })
          .limit(10),
        db
          .from("customer_addresses")
          .select(
            "id,recipient_name,phone,address_line_1,address_line_2,city,state_region,postal_code,country_code,is_default",
          )
          .eq("user_id", c.id)
          .limit(10),
      ]);
      if (request !== detailRequest.current) return;
      if (o.error || a.error) setDetailError(`Unable to load customer details: ${safeError(o.error || a.error)}.`);
      setOrders(o.error ? [] : ((o.data || []) as CustomerOrder[]));
      setAddresses(a.error ? [] : ((a.data || []) as CustomerAddress[]));
    } catch (e) {
      if (request === detailRequest.current) setDetailError(`Unable to load customer details: ${safeError(e)}.`);
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  }
  function closeDetails() {
    detailRequest.current++;
    setSelected(null);
    setOrders([]);
    setAddresses([]);
    setDetailLoading(false);
    setDetailError("");
  }
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">CUSTOMER DIRECTORY</div>
          <h1>Customers</h1>
          <p>Customer identity is returned only by an admin-claim-guarded server database function.</p>
        </div>
        <button className="button ghost" onClick={() => setReload((n) => n + 1)}>
          <RefreshCw size={15} />
          Refresh
        </button>
      </div>
      {error && (
        <div className="notice error" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}
      {!SUPABASE_CONFIGURED && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <Users size={16} />
          Connect Supabase to access authorized customer records.
        </div>
      )}
      <div className="toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            className="input"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            placeholder="Search name or email…"
          />
        </div>
        <span className="tag">Up to 50 per page</span>
      </div>
      <div className="two-col">
        <section className="card">
          <div className="section-title">
            <h2>{loading ? "Searching…" : `${rows.length} customer accounts`}</h2>
            <span className="tag">No passwords or tokens</span>
          </div>
          {rows.length ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Email</th>
                    <th>Joined</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => (
                    <tr className="table-row-link" key={c.id} onClick={() => void open(c)}>
                      <td data-label="Customer">
                        <div className="product-cell">
                          <div className="avatar">{(c.full_name?.[0] || c.email?.[0] || "?").toUpperCase()}</div>
                          <div>
                            <b>{c.full_name || "Name not provided"}</b>
                            <div className="tag">{c.phone || "Phone not provided"}</div>
                          </div>
                        </div>
                      </td>
                      <td data-label="Email">{c.email || "—"}</td>
                      <td data-label="Joined">{new Date(c.created_at).toLocaleDateString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <Users size={20} />
              </div>
              <strong>{loading ? "Loading customer records…" : "No customer records found"}</strong>
              <p>
                Search uses only auth.users email and the permitted customer profile fields; private credentials are
                never exposed.
              </p>
            </div>
          )}
          {(page > 0 || rows.length === PAGE_SIZE) && (
            <div className="section-title" style={{ marginTop: 14 }}>
              <button
                className="button small ghost"
                disabled={page === 0 || loading}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                Previous
              </button>
              <span className="tag">Page {page + 1}</span>
              <button
                className="button small ghost"
                disabled={rows.length < PAGE_SIZE || loading}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          )}
        </section>
        <aside className="card">
          {selected ? (
            <>
              <div className="section-title">
                <h2>Customer details</h2>
                <button className="button small ghost" onClick={closeDetails}>
                  Close
                </button>
              </div>
              <div className="product-cell" style={{ marginBottom: 17 }}>
                <div className="avatar">{(selected.full_name?.[0] || "?").toUpperCase()}</div>
                <div>
                  <b>{selected.full_name || "Name not provided"}</b>
                  <div className="tag">Customer since {new Date(selected.created_at).toLocaleDateString()}</div>
                </div>
              </div>
              <div className="stat-line">
                <span>Email</span>
                <b>{selected.email || "—"}</b>
              </div>
              <div className="stat-line">
                <span>Phone</span>
                <b>{selected.phone || "—"}</b>
              </div>
              {detailError && (
                <div className="notice error" style={{ marginTop: 12 }}>
                  {detailError}
                </div>
              )}
              <div className="subtle-divider" style={{ margin: "15px 0" }} />
              <b>Saved addresses</b>
              {detailLoading ? (
                <p className="helper">Loading customer details…</p>
              ) : addresses.length ? (
                addresses.map((a) => (
                  <div className="stat-line" key={a.id}>
                    <span>
                      {a.recipient_name}
                      {a.is_default ? " · default" : ""}
                      <br />
                      <small className="tag">
                        {[a.address_line_1, a.address_line_2, a.city, a.state_region, a.country_code]
                          .filter(Boolean)
                          .join(", ")}
                      </small>
                    </span>
                  </div>
                ))
              ) : (
                <p className="helper">No address data available or permitted.</p>
              )}
              <div className="subtle-divider" style={{ margin: "15px 0" }} />
              <b>Order history</b>
              {detailLoading ? (
                <p className="helper">Loading customer details…</p>
              ) : orders.length ? (
                orders.map((o) => (
                  <div className="stat-line" key={o.id}>
                    <span>
                      {o.tracking_code}
                      <br />
                      <small className="tag">
                        {new Date(o.created_at).toLocaleDateString()} · {o.payment_status} · unverified
                      </small>
                    </span>
                    <b>₦{Number(o.total_amount_ngn || 0).toLocaleString()}</b>
                  </div>
                ))
              ) : (
                <p className="helper">No order records available for this account.</p>
              )}
            </>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <Users size={20} />
              </div>
              <strong>Select a customer</strong>
              <p>View permitted profile, delivery address and order information.</p>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}
