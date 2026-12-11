"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  Check,
  Database,
  ExternalLink,
  Globe,
  Loader2,
  Phone,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { createProductHandoff, PRODUCT_HANDOFF_SESSION_KEY, safeHandoffPayloadBytes } from "@/lib/product-handoff";

/**
 * Supplier intelligence: discovery, the stored database, research, matches, the import
 * review queue, crawler activity and search configuration — one admin screen.
 *
 * Everything here reads and writes the real system:
 *
 * - **Discovery** runs the same adapter service ZENITSU's tools use, through
 *   `POST /api/suppliers/discover`, with its rate limit and refusal reporting intact.
 * - **Import review** is a queue, not an auto-importer. "Send to product editor" hands
 *   the candidate to the existing product editor as a short-lived draft and marks the
 *   candidate `handed_off`; the owner still sets the selling price and publishes.
 *   Nothing on this page can publish a product or place an order.
 * - **Crawler activity** shows what was fetched, what was refused and why — including
 *   robots.txt and rate-limit refusals, which are reported as outcomes, not hidden.
 *
 * The voice display preference ("Show written responses during calls") lives on the
 * Zenitsu settings page and is linked from the header rather than duplicated here: one
 * writer for a persisted setting, so a second form cannot overwrite the rest of it.
 */

type Section = "discover" | "database" | "research" | "reviews" | "activity";

type DiscoveryOutcome = {
  status: "completed" | "refused" | "failed" | "rate_limited" | "misconfigured";
  source: string;
  query: string | null;
  category: string | null;
  runId: number | null;
  discovered: number;
  created: number;
  updated: number;
  suppliers: number;
  notes: string[];
  error: string | null;
  durationMs: number;
};

type SupplierRow = {
  id: string;
  source_platform: string;
  source_key: string;
  name: string;
  country: string | null;
  location: string | null;
  website: string | null;
  verification: string | null;
  source_url: string | null;
  last_checked_at: string | null;
};

type ProductRow = {
  id: string;
  source_platform: string;
  name: string;
  category: string | null;
  brand: string | null;
  sku: string | null;
  price: string | null;
  currency: string;
  price_unit: string | null;
  images: string[];
  stock_status: string | null;
  moq: string | null;
  shipping: string | null;
  source_url: string;
  last_discovered_at: string | null;
  supplier: { id: string; name: string; location: string | null; country: string | null } | null;
};

type ResearchRow = {
  id: string;
  query: string;
  category: string | null;
  intent: string | null;
  source: string | null;
  researched_at: string;
};

type MatchRow = {
  id: string;
  research_product_key: string;
  match_class: "exact" | "strong" | "possible" | "none";
  confidence: number;
  evidence: string[] | null;
  last_checked_at: string | null;
  supplier_product: {
    id: string;
    name: string;
    price: string | null;
    currency: string;
    stock_status: string | null;
    source_url: string;
    images: string[];
    moq: string | null;
    shipping: string | null;
    brand: string | null;
    sku: string | null;
    supplier: { name: string; location: string | null; country: string | null } | null;
  } | null;
};

type ReviewRow = {
  id: string;
  status: "pending" | "handed_off" | "rejected";
  product: Record<string, unknown>;
  supplier: Record<string, unknown>;
  research: Record<string, unknown> | null;
  estimate: Record<string, unknown> | null;
  source_product_id: string | null;
  created_at: string;
  decided_at: string | null;
  decision_note: string | null;
};

type RunRow = {
  id: number;
  source: string;
  query: string | null;
  search_request: string | null;
  status: string;
  records_discovered: number | null;
  records_new: number | null;
  records_updated: number | null;
  error: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
};

type StatusPayload = {
  runs: RunRow[];
  sources: Array<{
    key: string;
    label: string;
    kind: string;
    base_url: string | null;
    access_mode: string | null;
    enabled: boolean;
    last_status: string | null;
    last_checked_at: string | null;
  }>;
  readiness: Record<string, { ready: boolean; reason: string; access_mode: string | null }>;
  tavily: { configured: boolean; note: string };
  limits: { runs_per_source_per_hour: number; discovery_limit_per_run: number };
};

const SECTIONS: Array<{ id: Section; label: string; icon: typeof Search }> = [
  { id: "discover", label: "Discover", icon: Search },
  { id: "database", label: "Supplier database", icon: Database },
  { id: "research", label: "Research & matches", icon: Sparkles },
  { id: "reviews", label: "Import review", icon: Upload },
  { id: "activity", label: "Crawler activity", icon: Activity },
];

const MATCH_TONES: Record<string, string> = {
  exact: "#2f9e6e",
  strong: "#4c7bf0",
  possible: "#e8b73c",
  none: "#8b93a7",
};

function text(value: unknown, fallback = "—"): string {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number") return String(value);
  return fallback;
}

function money(amount: unknown, currency: unknown): string {
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  return `${String(currency ?? "NGN")} ${value.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

export default function ZenitsuSuppliersPage() {
  const router = useRouter();
  const [section, setSection] = useState<Section>("discover");
  const [error, setError] = useState<string | null>(null);

  // Discovery
  const [source, setSource] = useState<"ebizan" | "international">("ebizan");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [limit, setLimit] = useState(10);
  const [discovering, setDiscovering] = useState(false);
  const [outcome, setOutcome] = useState<DiscoveryOutcome | null>(null);

  // Database
  const [dbKind, setDbKind] = useState<"suppliers" | "products">("products");
  const [dbQuery, setDbQuery] = useState("");
  const [suppliers, setSuppliers] = useState<SupplierRow[]>([]);
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [dbLoading, setDbLoading] = useState(false);

  // Research
  const [research, setResearch] = useState<ResearchRow[]>([]);
  const [selectedResearch, setSelectedResearch] = useState<string | null>(null);
  const [matches, setMatches] = useState<MatchRow[]>([]);
  const [matchesLoading, setMatchesLoading] = useState(false);
  const [matching, setMatching] = useState(false);

  // Import review
  const [reviews, setReviews] = useState<ReviewRow[]>([]);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Activity
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);

  const fail = useCallback((message: string) => setError(message), []);

  // -----------------------------------------------------------------------------------
  // Loaders
  // -----------------------------------------------------------------------------------
  const loadDatabase = useCallback(async () => {
    setDbLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ kind: dbKind, limit: "100" });
      if (dbQuery.trim()) params.set("q", dbQuery.trim());
      const response = await fetch(`/api/suppliers?${params.toString()}`, { cache: "no-store" });
      const payload = (await response.json().catch(() => ({}))) as {
        suppliers?: SupplierRow[];
        products?: ProductRow[];
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error || "Could not load supplier data.");
      setSuppliers(payload.suppliers ?? []);
      setProducts(payload.products ?? []);
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not load supplier data.");
    } finally {
      setDbLoading(false);
    }
  }, [dbKind, dbQuery, fail]);

  const loadResearch = useCallback(async () => {
    setError(null);
    try {
      const response = await fetch("/api/suppliers/research?limit=50", { cache: "no-store" });
      const payload = (await response.json().catch(() => ({}))) as { research?: ResearchRow[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not load research.");
      setResearch(payload.research ?? []);
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not load research.");
    }
  }, [fail]);

  const loadReviews = useCallback(async () => {
    setReviewsLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/product-import-reviews?limit=50", { cache: "no-store" });
      const payload = (await response.json().catch(() => ({}))) as { reviews?: ReviewRow[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not load the review queue.");
      setReviews(payload.reviews ?? []);
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not load the review queue.");
    } finally {
      setReviewsLoading(false);
    }
  }, [fail]);

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/suppliers/status", { cache: "no-store" });
      const payload = (await response.json().catch(() => ({}))) as StatusPayload & { error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not load crawler activity.");
      setStatus(payload);
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not load crawler activity.");
    } finally {
      setStatusLoading(false);
    }
  }, [fail]);

  const loadMatches = useCallback(async (researchId: string) => {
    setMatchesLoading(true);
    try {
      const response = await fetch(`/api/suppliers/research?id=${encodeURIComponent(researchId)}`, {
        cache: "no-store",
      });
      const payload = (await response.json().catch(() => ({}))) as { matches?: MatchRow[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "Could not load matches.");
      setMatches(payload.matches ?? []);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load matches.");
    } finally {
      setMatchesLoading(false);
    }
  }, []);

  // First paint: everything the screen can show, once.
  useEffect(() => {
    void loadDatabase();
    void loadResearch();
    void loadReviews();
    void loadStatus();
    // The loaders are stable per render cycle; running them once is the intent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (section === "database") void loadDatabase();
    if (section === "activity") void loadStatus();
    if (section === "reviews") void loadReviews();
  }, [section, loadDatabase, loadStatus, loadReviews]);

  // -----------------------------------------------------------------------------------
  // Actions
  // -----------------------------------------------------------------------------------
  async function runDiscovery() {
    if (!query.trim() && !category.trim()) {
      setError("Give a product query or a category to search for.");
      return;
    }
    setDiscovering(true);
    setError(null);
    setOutcome(null);
    try {
      const response = await fetch("/api/suppliers/discover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source,
          query: query.trim() || undefined,
          category: category.trim() || undefined,
          limit,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        outcome?: DiscoveryOutcome;
        error?: string;
      };
      setOutcome(payload.outcome ?? null);
      if (!response.ok && !payload.outcome) throw new Error(payload.error || "Discovery failed.");
      void loadDatabase();
      void loadStatus();
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Discovery failed.");
    } finally {
      setDiscovering(false);
    }
  }

  async function runMatch(researchId: string) {
    setMatching(true);
    setError(null);
    try {
      const response = await fetch("/api/suppliers/research", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ research_id: researchId }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        outcome?: { created?: number; matched?: number; checked?: number };
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error || "Matching failed.");
      await loadMatches(researchId);
      setNotice(
        payload.outcome
          ? `Matched: ${payload.outcome.matched ?? 0} supplier listing(s) linked, ${payload.outcome.checked ?? 0} checked.`
          : "Matching finished.",
      );
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Matching failed.");
    } finally {
      setMatching(false);
    }
  }

  /**
   * Hands a candidate to the existing product editor as a short-lived draft, then marks
   * the candidate `handed_off`. The editor — not this page — asks for the public selling
   * price and the stock confirmation, and nothing is published until the owner says so.
   */
  async function sendToEditor(review: ReviewRow) {
    setError(null);
    setNotice(null);
    setActing(review.id);
    try {
      const product = review.product ?? {};
      const supplier = review.supplier ?? {};
      const sourceUrl = text(product.source_url, "");
      if (!/^https?:\/\//.test(sourceUrl)) {
        throw new Error("This candidate has no source URL, so it cannot be handed to the editor safely.");
      }
      const host = new URL(sourceUrl).hostname.toLowerCase();
      const images = Array.isArray(product.images)
        ? (product.images as string[]).filter((url) => typeof url === "string")
        : [];

      const handoffSource = {
        url: sourceUrl,
        supplier_host: host,
        captured_at: review.created_at,
        history_id: null,
        title: text(product.name, null as unknown as string) || null,
        brand: (product.brand as string | null) ?? null,
        price:
          product.supplier_price === null || product.supplier_price === undefined
            ? null
            : String(product.supplier_price),
        currency: (product.currency as string | null) ?? null,
        original_price: null,
        description: (product.description as string | null) ?? null,
        images: images.slice(0, 8),
        features: [],
        specifications: {},
        variations: [],
        sku: (product.sku as string | null) ?? null,
        availability: (product.stock_status as string | null) ?? null,
        category: (product.category as string | null) ?? null,
        seller: typeof supplier.name === "string" ? supplier.name : null,
      };

      const draft = createProductHandoff([handoffSource], {
        title: text(product.name, null as unknown as string) || null,
        brand: (product.brand as string | null) ?? null,
        description: (product.description as string | null) ?? null,
        supplier_reference_price:
          product.supplier_price === null || product.supplier_price === undefined
            ? null
            : String(product.supplier_price),
        supplier_reference_currency: (product.currency as string | null) ?? null,
        sku: (product.sku as string | null) ?? null,
        images,
        image_sources: (product.image_sources as Record<string, string>) ?? {},
        features: [],
        specifications: {},
        variations: [],
      });
      if (!draft) throw new Error("Could not create a valid, expiring product draft.");

      const serialized = JSON.stringify(draft);
      if (!safeHandoffPayloadBytes(serialized)) throw new Error("The draft is too large to hand off safely.");
      window.sessionStorage.setItem(PRODUCT_HANDOFF_SESSION_KEY, serialized);

      // Record the decision only after the draft is safely stored: a candidate marked
      // `handed_off` with no draft would be a candidate nobody can act on again.
      const response = await fetch("/api/product-import-reviews", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: review.id, status: "handed_off", note: "Sent to the product editor." }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        window.sessionStorage.removeItem(PRODUCT_HANDOFF_SESSION_KEY);
        throw new Error(payload.error || "Could not record the hand-off.");
      }

      setNotice(
        "Draft is ready. The product editor will ask you to add the public NGN selling price and confirm stock.",
      );
      router.push("/products/new?handoff=1");
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not hand this candidate to the editor.");
    } finally {
      setActing(null);
    }
  }

  async function rejectReview(review: ReviewRow) {
    setError(null);
    setNotice(null);
    setActing(review.id);
    try {
      const response = await fetch("/api/product-import-reviews", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: review.id,
          status: "rejected",
          note: "Rejected from the Zenitsu suppliers screen.",
        }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || "Could not record the decision.");
      }
      await loadReviews();
      setNotice("Candidate rejected. It stays in the history and can be prepared again later.");
    } catch (caught) {
      fail(caught instanceof Error ? caught.message : "Could not record the decision.");
    } finally {
      setActing(null);
    }
  }

  // -----------------------------------------------------------------------------------
  // Render
  // -----------------------------------------------------------------------------------
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">ZENITSU · SUPPLIER INTELLIGENCE</div>
          <h1>Suppliers</h1>
          <p>
            Discover listings from your configured sources, research products on the wider web, match them against
            stored suppliers, and queue what looks right for your approval. Nothing here publishes or orders anything.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Link className="button ghost" href="/zenitsu/settings">
            <SlidersHorizontal size={15} /> Call display &amp; voice
          </Link>
          <button className="button ghost" onClick={() => void loadStatus()}>
            <RefreshCw size={15} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="notice" style={{ marginBottom: 14 }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      )}
      {notice && (
        <div className="notice" style={{ marginBottom: 14 }}>
          <Check size={16} />
          <div>{notice}</div>
        </div>
      )}

      <div className="pill-row" style={{ marginBottom: 16, flexWrap: "wrap" }}>
        {SECTIONS.map((entry) => {
          const Icon = entry.icon;
          const active = section === entry.id;
          return (
            <button
              key={entry.id}
              className="pill"
              onClick={() => setSection(entry.id)}
              aria-pressed={active}
              style={{
                display: "inline-flex",
                gap: 7,
                alignItems: "center",
                border: active ? "1px solid var(--accent, #4b7dff)" : "1px solid var(--line)",
                background: active ? "rgba(75,125,255,0.14)" : "transparent",
              }}
            >
              <Icon size={14} /> {entry.label}
            </button>
          );
        })}
      </div>

      {/* ------------------------------------------------------------------ Discover */}
      {section === "discover" && (
        <section className="card" style={{ display: "grid", gap: 14 }}>
          <div className="section-title">
            <h2 style={{ fontSize: 16 }}>Discover supplier listings</h2>
            <Search size={16} color="#76a2ff" />
          </div>
          <p style={{ margin: 0, fontSize: 13, opacity: 0.7, lineHeight: 1.6 }}>
            Runs the configured source adapter with robots.txt checks, pacing and the hourly limit. Ebizan works out of
            the box; the international source needs an authorised API or a host you have written permission for — if it
            is missing, this says exactly what is missing instead of pretending.
          </p>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ fontSize: 12.5, opacity: 0.8 }}>
              Source
              <select
                className="input"
                value={source}
                onChange={(event) => setSource(event.target.value as "ebizan" | "international")}
                style={{ display: "block", marginTop: 6, minWidth: 170 }}
              >
                <option value="ebizan">Ebizan (Nigeria)</option>
                <option value="international">International source</option>
              </select>
            </label>
            <label style={{ fontSize: 12.5, opacity: 0.8, flex: "1 1 220px" }}>
              Product query
              <input
                className="input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="e.g. office chair"
                style={{ display: "block", marginTop: 6, width: "100%" }}
              />
            </label>
            <label style={{ fontSize: 12.5, opacity: 0.8, flex: "1 1 180px" }}>
              Category (optional)
              <input
                className="input"
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                placeholder="e.g. Electronics"
                style={{ display: "block", marginTop: 6, width: "100%" }}
              />
            </label>
            <label style={{ fontSize: 12.5, opacity: 0.8 }}>
              Results
              <input
                className="input"
                type="number"
                min={1}
                max={40}
                value={limit}
                onChange={(event) => setLimit(Math.min(40, Math.max(1, Number(event.target.value) || 1)))}
                style={{ display: "block", marginTop: 6, width: 90 }}
              />
            </label>
            <button
              className="button primary"
              onClick={() => void runDiscovery()}
              disabled={discovering}
              style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
            >
              {discovering ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
              {discovering ? "Searching…" : "Search this source"}
            </button>
          </div>

          {outcome && (
            <div
              style={{
                border: "1px solid var(--line)",
                borderRadius: 12,
                padding: 14,
                background:
                  outcome.status === "completed"
                    ? "rgba(47,158,110,0.08)"
                    : outcome.status === "rate_limited" || outcome.status === "misconfigured"
                      ? "rgba(232,183,60,0.08)"
                      : "rgba(224,82,82,0.08)",
              }}
            >
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <strong style={{ textTransform: "capitalize" }}>{outcome.status.replace("_", " ")}</strong>
                <span style={{ fontSize: 13, opacity: 0.75 }}>
                  {outcome.discovered} seen · {outcome.created} new · {outcome.updated} updated · {outcome.suppliers}{" "}
                  suppliers · {(outcome.durationMs / 1000).toFixed(1)}s
                </span>
              </div>
              {outcome.error && <p style={{ margin: "8px 0 0", fontSize: 13, lineHeight: 1.6 }}>{outcome.error}</p>}
              {outcome.notes.length > 0 && (
                <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13, lineHeight: 1.7 }}>
                  {outcome.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}

      {/* ------------------------------------------------------------------ Database */}
      {section === "database" && (
        <section className="card" style={{ display: "grid", gap: 14 }}>
          <div className="section-title">
            <h2 style={{ fontSize: 16 }}>Supplier database</h2>
            <Database size={16} color="#76a2ff" />
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="pill-row" style={{ margin: 0 }}>
              <button className="pill" onClick={() => setDbKind("products")} aria-pressed={dbKind === "products"}>
                Listings
              </button>
              <button className="pill" onClick={() => setDbKind("suppliers")} aria-pressed={dbKind === "suppliers"}>
                Sellers
              </button>
            </div>
            <input
              className="input"
              value={dbQuery}
              onChange={(event) => setDbQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void loadDatabase();
              }}
              placeholder="Filter by name or category…"
              style={{ flex: "1 1 240px" }}
            />
            <button className="button" onClick={() => void loadDatabase()} disabled={dbLoading}>
              {dbLoading ? <Loader2 size={14} className="spin" /> : <Search size={14} />} Filter
            </button>
          </div>

          {dbKind === "suppliers" ? (
            <div style={{ display: "grid", gap: 8 }}>
              {suppliers.length === 0 && !dbLoading && (
                <p style={{ margin: 0, opacity: 0.7, fontSize: 13.5 }}>
                  No sellers stored yet. Run a discovery and the sellers behind the listings appear here.
                </p>
              )}
              {suppliers.map((supplier) => (
                <div
                  key={supplier.id}
                  style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}
                >
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <strong>{supplier.name}</strong>
                    <span className="pill" style={{ fontSize: 10.5 }}>
                      {supplier.source_platform}
                    </span>
                    {supplier.verification && (
                      <span className="pill" style={{ fontSize: 10.5 }}>
                        {supplier.verification}
                      </span>
                    )}
                  </div>
                  <div style={{ opacity: 0.72, marginTop: 4 }}>
                    {[supplier.location, supplier.country].filter(Boolean).join(", ") || "Location not stated"}
                    {supplier.website ? ` · ${supplier.website}` : ""}
                  </div>
                  <div style={{ opacity: 0.6, marginTop: 4, fontSize: 12 }}>
                    Last checked{" "}
                    {supplier.last_checked_at ? new Date(supplier.last_checked_at).toLocaleString() : "never"}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {products.length === 0 && !dbLoading && (
                <p style={{ margin: 0, opacity: 0.7, fontSize: 13.5 }}>
                  No listings stored yet. Run a discovery first — listings land here with price, stock and their source
                  URL, so every figure stays traceable.
                </p>
              )}
              {products.map((product) => (
                <div
                  key={product.id}
                  style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}
                >
                  <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                    {product.images?.[0] ? (
                      <img
                        src={product.images[0]}
                        alt=""
                        width={46}
                        height={46}
                        style={{ borderRadius: 8, objectFit: "cover", background: "#0d1117" }}
                      />
                    ) : null}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <strong>{product.name}</strong>
                        <span className="pill" style={{ fontSize: 10.5 }}>
                          {product.source_platform}
                        </span>
                        {product.stock_status && (
                          <span className="pill" style={{ fontSize: 10.5 }}>
                            {product.stock_status.replace("_", " ")}
                          </span>
                        )}
                      </div>
                      <div style={{ opacity: 0.78, marginTop: 4 }}>
                        {money(product.price, product.currency)}
                        {product.price_unit ? ` / ${product.price_unit}` : ""}
                        {product.moq ? ` · MOQ ${product.moq}` : ""}
                        {product.brand ? ` · ${product.brand}` : ""}
                        {product.sku ? ` · SKU ${product.sku}` : ""}
                      </div>
                      <div style={{ opacity: 0.65, marginTop: 4, fontSize: 12 }}>
                        {product.supplier ? `Seller: ${product.supplier.name}` : "Seller unknown"}
                        {product.category ? ` · ${product.category}` : ""}
                        {product.last_discovered_at
                          ? ` · discovered ${new Date(product.last_discovered_at).toLocaleDateString()}`
                          : ""}
                      </div>
                      {product.source_url && (
                        <a
                          href={product.source_url}
                          target="_blank"
                          rel="noopener noreferrer nofollow"
                          style={{ display: "inline-flex", gap: 6, alignItems: "center", marginTop: 6, fontSize: 12.5 }}
                        >
                          <ExternalLink size={12} /> Open the source listing
                        </a>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* ------------------------------------------------------------------ Research */}
      {section === "research" && (
        <section className="card" style={{ display: "grid", gap: 14 }}>
          <div className="section-title">
            <h2 style={{ fontSize: 16 }}>Product research &amp; supplier matches</h2>
            <Sparkles size={16} color="#76a2ff" />
          </div>
          <p style={{ margin: 0, fontSize: 13, opacity: 0.7, lineHeight: 1.6 }}>
            Research rows come from ZENITSU&apos;s web search tools. Matching compares those researched products against
            stored listings by name, brand, model, SKU and specs — images alone never make an exact match. Ask ZENITSU
            to research a product, or run a discovery here first.
          </p>

          {research.length === 0 && (
            <p style={{ margin: 0, opacity: 0.7, fontSize: 13.5 }}>
              No research stored yet. In chat, ask ZENITSU to research a product — every search he stores appears here.
            </p>
          )}

          <div style={{ display: "grid", gap: 8 }}>
            {research.map((row) => {
              const open = selectedResearch === row.id;
              return (
                <div key={row.id} style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px" }}>
                  <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5 }}>{row.query}</strong>
                    {row.category && (
                      <span className="pill" style={{ fontSize: 10.5 }}>
                        {row.category}
                      </span>
                    )}
                    <span style={{ fontSize: 12, opacity: 0.6 }}>
                      {row.source ?? "web"} · {new Date(row.researched_at).toLocaleString()}
                    </span>
                    <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
                      <button
                        className="button small"
                        onClick={() => {
                          setSelectedResearch(open ? null : row.id);
                          if (!open) void loadMatches(row.id);
                        }}
                      >
                        {open ? "Hide matches" : "Show matches"}
                      </button>
                      <button className="button small" onClick={() => void runMatch(row.id)} disabled={matching}>
                        {matching ? <Loader2 size={13} className="spin" /> : <Search size={13} />} Match suppliers
                      </button>
                    </div>
                  </div>

                  {open && (
                    <div style={{ marginTop: 10 }}>
                      {matchesLoading ? (
                        <p style={{ margin: 0, fontSize: 13, opacity: 0.7 }}>
                          <Loader2 size={13} className="spin" /> Reading matches…
                        </p>
                      ) : matches.length === 0 ? (
                        <p style={{ margin: 0, fontSize: 13, opacity: 0.7 }}>
                          No stored listing matches this research yet. Run a discovery for this product first — an
                          honest &quot;no match&quot; is the correct answer, not a placeholder.
                        </p>
                      ) : (
                        <div style={{ display: "grid", gap: 8 }}>
                          {matches.map((match) => (
                            <div
                              key={match.id}
                              style={{
                                border: "1px solid var(--line)",
                                borderRadius: 8,
                                padding: "9px 11px",
                                fontSize: 13,
                              }}
                            >
                              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                                <span
                                  className="pill"
                                  style={{
                                    fontSize: 10.5,
                                    borderColor: MATCH_TONES[match.match_class],
                                    color: MATCH_TONES[match.match_class],
                                  }}
                                >
                                  {match.match_class} · {Math.round(match.confidence * 100)}%
                                </span>
                                <strong>{match.supplier_product?.name ?? "Listing unavailable"}</strong>
                                {match.supplier_product && (
                                  <span style={{ opacity: 0.75 }}>
                                    {money(match.supplier_product.price, match.supplier_product.currency)}
                                    {match.supplier_product.supplier
                                      ? ` · ${match.supplier_product.supplier.name}`
                                      : ""}
                                  </span>
                                )}
                              </div>
                              {match.evidence && match.evidence.length > 0 && (
                                <ul style={{ margin: "6px 0 0", paddingLeft: 18, opacity: 0.75, fontSize: 12.5 }}>
                                  {match.evidence.slice(0, 4).map((line) => (
                                    <li key={line}>{line}</li>
                                  ))}
                                </ul>
                              )}
                              {match.supplier_product?.source_url && (
                                <a
                                  href={match.supplier_product.source_url}
                                  target="_blank"
                                  rel="noopener noreferrer nofollow"
                                  style={{
                                    display: "inline-flex",
                                    gap: 6,
                                    alignItems: "center",
                                    marginTop: 6,
                                    fontSize: 12.5,
                                  }}
                                >
                                  <ExternalLink size={12} /> Source listing
                                </a>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ------------------------------------------------------------ Import review */}
      {section === "reviews" && (
        <section className="card" style={{ display: "grid", gap: 14 }}>
          <div className="section-title">
            <h2 style={{ fontSize: 16 }}>Product import review</h2>
            <Upload size={16} color="#76a2ff" />
          </div>
          <p style={{ margin: 0, fontSize: 13, opacity: 0.7, lineHeight: 1.6 }}>
            Candidates queued by ZENITSU&apos;s <code>prepare_product_import</code> tool. Sending one to the product
            editor starts a draft — you still set the public price and confirm stock before anything is published.
            Rejecting one records your decision and keeps the history.
          </p>

          {reviewsLoading && (
            <p style={{ margin: 0, fontSize: 13, opacity: 0.7 }}>
              <Loader2 size={13} className="spin" /> Loading the queue…
            </p>
          )}
          {!reviewsLoading && reviews.length === 0 && (
            <p style={{ margin: 0, opacity: 0.7, fontSize: 13.5 }}>
              The queue is empty. When ZENITSU prepares a candidate in chat, it appears here first — never in your
              catalogue directly.
            </p>
          )}

          <div style={{ display: "grid", gap: 10 }}>
            {reviews.map((review) => {
              const product = review.product ?? {};
              const supplier = review.supplier ?? {};
              const estimate = review.estimate ?? {};
              return (
                <div
                  key={review.id}
                  style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "12px 14px" }}
                >
                  <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                    {Array.isArray(product.images) && (product.images as string[])[0] ? (
                      <img
                        src={(product.images as string[])[0]}
                        alt=""
                        width={54}
                        height={54}
                        style={{ borderRadius: 8, objectFit: "cover", background: "#0d1117" }}
                      />
                    ) : null}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <strong>{text(product.name, "Untitled candidate")}</strong>
                        <span className="pill" style={{ fontSize: 10.5 }}>
                          {text(supplier.name, "Seller unknown")}
                        </span>
                      </div>
                      <div style={{ opacity: 0.78, marginTop: 5, fontSize: 13 }}>
                        Supplier price: {money(product.supplier_price, product.currency)}
                        {typeof estimate.estimated_selling_price_ngn === "number"
                          ? ` · estimated selling price ₦${Math.round(estimate.estimated_selling_price_ngn).toLocaleString("en-NG")} (estimate)`
                          : ""}
                      </div>
                      {Array.isArray(estimate.assumptions) && (estimate.assumptions as string[]).length > 0 && (
                        <div style={{ opacity: 0.65, marginTop: 5, fontSize: 12.5 }}>
                          {(estimate.assumptions as string[]).map((line) => (
                            <div key={line}>· {line}</div>
                          ))}
                        </div>
                      )}
                      <div style={{ opacity: 0.6, marginTop: 5, fontSize: 12 }}>
                        Queued {new Date(review.created_at).toLocaleString()}
                        {review.decided_at ? ` · decided ${new Date(review.decided_at).toLocaleString()}` : ""}
                      </div>
                    </div>
                  </div>

                  {review.status === "pending" && (
                    <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                      <button
                        className="button primary"
                        onClick={() => void sendToEditor(review)}
                        disabled={acting === review.id}
                        style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
                      >
                        {acting === review.id ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}
                        Send to product editor
                      </button>
                      <button
                        className="button"
                        onClick={() => void rejectReview(review)}
                        disabled={acting === review.id}
                        style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
                      >
                        <X size={14} /> Reject
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ---------------------------------------------------------------- Activity */}
      {section === "activity" && (
        <section className="card" style={{ display: "grid", gap: 14 }}>
          <div className="section-title">
            <h2 style={{ fontSize: 16 }}>Crawler activity &amp; source status</h2>
            <Activity size={16} color="#76a2ff" />
          </div>

          {statusLoading && !status && (
            <p style={{ margin: 0, fontSize: 13, opacity: 0.7 }}>
              <Loader2 size={13} className="spin" /> Loading activity…
            </p>
          )}

          {status && (
            <>
              {/* Readiness first: this is the screen that answers "is it wired up". */}
              <div style={{ display: "grid", gap: 8 }}>
                <div style={{ fontSize: 12.5, letterSpacing: "0.08em", opacity: 0.65, textTransform: "uppercase" }}>
                  External services
                </div>
                {Object.entries(status.readiness).map(([key, entry]) => (
                  <div
                    key={key}
                    style={{
                      border: "1px solid var(--line)",
                      borderRadius: 10,
                      padding: "10px 12px",
                      display: "flex",
                      gap: 10,
                      alignItems: "flex-start",
                      fontSize: 13,
                    }}
                  >
                    {entry.ready ? (
                      <Check size={15} color="#2f9e6e" style={{ marginTop: 2, flexShrink: 0 }} />
                    ) : (
                      <AlertTriangle size={15} color="#e8b73c" style={{ marginTop: 2, flexShrink: 0 }} />
                    )}
                    <div>
                      <strong style={{ textTransform: "capitalize" }}>{key}</strong>{" "}
                      <span className="pill" style={{ fontSize: 10.5, marginLeft: 6 }}>
                        {entry.access_mode ?? "local"}
                      </span>
                      <div style={{ opacity: 0.75, marginTop: 3, lineHeight: 1.55 }}>{entry.reason}</div>
                    </div>
                  </div>
                ))}
                <div
                  style={{
                    border: "1px solid var(--line)",
                    borderRadius: 10,
                    padding: "10px 12px",
                    display: "flex",
                    gap: 10,
                    alignItems: "flex-start",
                    fontSize: 13,
                  }}
                >
                  {status.tavily.configured ? (
                    <Check size={15} color="#2f9e6e" style={{ marginTop: 2, flexShrink: 0 }} />
                  ) : (
                    <AlertTriangle size={15} color="#e8b73c" style={{ marginTop: 2, flexShrink: 0 }} />
                  )}
                  <div>
                    <strong>Web search (Tavily)</strong>
                    <div style={{ opacity: 0.75, marginTop: 3, lineHeight: 1.55 }}>{status.tavily.note}</div>
                  </div>
                </div>
              </div>

              <div style={{ display: "grid", gap: 8 }}>
                <div style={{ fontSize: 12.5, letterSpacing: "0.08em", opacity: 0.65, textTransform: "uppercase" }}>
                  Source configuration
                </div>
                {status.sources.map((row) => (
                  <div
                    key={row.key}
                    style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}
                  >
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <strong>{row.label}</strong>
                      <span className="pill" style={{ fontSize: 10.5 }}>
                        {row.enabled ? "enabled" : "disabled"}
                      </span>
                      {row.access_mode && (
                        <span className="pill" style={{ fontSize: 10.5 }}>
                          {row.access_mode}
                        </span>
                      )}
                      {row.last_status && (
                        <span style={{ opacity: 0.65, fontSize: 12.5 }}>last: {row.last_status}</span>
                      )}
                    </div>
                    {row.base_url && (
                      <div style={{ opacity: 0.65, marginTop: 4, fontSize: 12.5, wordBreak: "break-all" }}>
                        {row.base_url}
                      </div>
                    )}
                  </div>
                ))}
                <p style={{ margin: "2px 0 0", fontSize: 12.5, opacity: 0.65, lineHeight: 1.6 }}>
                  Limits: {status.limits.runs_per_source_per_hour} runs per source per hour, up to{" "}
                  {status.limits.discovery_limit_per_run} listings per run. API keys are never stored here — they live
                  in the server environment.
                </p>
              </div>

              <div style={{ display: "grid", gap: 8 }}>
                <div style={{ fontSize: 12.5, letterSpacing: "0.08em", opacity: 0.65, textTransform: "uppercase" }}>
                  Recent runs
                </div>
                {status.runs.length === 0 && (
                  <p style={{ margin: 0, fontSize: 13, opacity: 0.7 }}>
                    No runs recorded yet. Refusals are recorded too, so this list shows the truth either way.
                  </p>
                )}
                {status.runs.map((run) => (
                  <div
                    key={run.id}
                    style={{ border: "1px solid var(--line)", borderRadius: 10, padding: "10px 12px", fontSize: 13 }}
                  >
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <span
                        className="pill"
                        style={{
                          fontSize: 10.5,
                          color:
                            run.status === "completed"
                              ? "#2f9e6e"
                              : run.status === "refused" || run.status === "rate_limited"
                                ? "#e8b73c"
                                : "#e05252",
                        }}
                      >
                        {run.status}
                      </span>
                      <strong>{run.source}</strong>
                      <span style={{ opacity: 0.75 }}>{run.search_request ?? run.query ?? "—"}</span>
                      <span style={{ opacity: 0.6, fontSize: 12.5, marginLeft: "auto" }}>
                        {run.records_new ?? 0} new · {run.records_updated ?? 0} updated
                        {run.duration_ms ? ` · ${(run.duration_ms / 1000).toFixed(1)}s` : ""}
                        {run.started_at ? ` · ${new Date(run.started_at).toLocaleString()}` : ""}
                      </span>
                    </div>
                    {run.error && (
                      <div style={{ opacity: 0.75, marginTop: 5, fontSize: 12.5, lineHeight: 1.55 }}>{run.error}</div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 12.5, opacity: 0.7 }}>
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <Globe size={13} /> Public pages only: robots.txt, pacing and refusals are enforced by the adapters.
            </span>
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <ShieldCheck size={13} /> Approval required before anything reaches your catalogue.
            </span>
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <Phone size={13} /> Voice display preference lives in Zenitsu settings.
            </span>
          </div>
        </section>
      )}
    </>
  );
}
