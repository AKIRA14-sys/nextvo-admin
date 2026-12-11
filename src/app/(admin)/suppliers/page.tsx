"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Factory, Loader2, RefreshCw, Search, Truck, X } from "lucide-react";
import { useToast } from "@/components/Toast";

/**
 * Supplier discovery.
 *
 * A view over what ZENITSU's supplier tools have read, plus the controls to run a crawl
 * and decide import candidates. Every panel states where its data came from and when, and
 * prices show the currency the *source* stated — or say plainly that it stated none.
 *
 * Nothing on this page adds a product to the catalogue. "Prepare import" files a candidate;
 * approving it raises a request in the approval centre, because importing is an
 * approval-required action.
 */

type Product = {
  id: string;
  name: string;
  category: string | null;
  price: number | null;
  currency: string | null;
  price_label: string;
  in_stock: boolean | null;
  source: string;
  source_url: string | null;
  images: string[] | null;
  supplier: { name?: string; country?: string; nigeria_verified?: boolean } | null;
  last_seen_at: string;
};

type Candidate = {
  id: string;
  status: "pending" | "approved" | "rejected";
  note: string;
  created_at: string;
  approval_id: string | null;
  sp: { name?: string; price?: number; currency?: string; source?: string } | null;
};

type Activity = {
  source: string;
  status: "ok" | "not_configured" | "error";
  message: string;
  fetched: number;
  created: number;
  updated: number;
  created_at: string;
};

type Source = { id: string; label: string; configured: boolean; reason: string | null };

type Payload = {
  sources: Source[];
  products: Product[];
  candidates: Candidate[];
  activity: Activity[];
  errors: string[];
  setup_required: boolean;
  migration: string;
};

function relTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "unknown";
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

export default function SuppliersPage() {
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/suppliers", { cache: "no-store" });
      const body = (await response.json()) as Payload & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not load suppliers.");
      setData(body);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load suppliers.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function runCrawl(source: Source) {
    setBusy(`crawl:${source.id}`);
    try {
      const response = await fetch("/api/suppliers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "crawl", source: source.id, search: search.trim() || undefined }),
      });
      const result = (await response.json()) as { status?: string; message?: string };
      if (result.status === "not_configured") toast.show(result.message ?? "Source not configured.", "success");
      else if (!response.ok) toast.show(result.message ?? "The crawl failed.", "error");
      else toast.show(result.message ?? "Crawl finished.", "success");
      await load();
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "The crawl failed.", "error");
    } finally {
      setBusy(null);
    }
  }

  async function decide(candidate: Candidate, approve: boolean) {
    setBusy(`decide:${candidate.id}`);
    try {
      const response = await fetch(`/api/suppliers/import-candidates/${candidate.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approve, note: approve ? "Approved from the supplier review queue." : "Rejected." }),
      });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "The decision could not be recorded.");
      toast.show(approve ? "Approved — a request is now in the approval centre." : "Rejected.", "success");
      await load();
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "The decision could not be recorded.", "error");
    } finally {
      setBusy(null);
    }
  }

  const filtered = (data?.products ?? []).filter((p) =>
    search.trim() ? p.name.toLowerCase().includes(search.trim().toLowerCase()) : true,
  );

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 p-4 pb-24">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Factory className="h-6 w-6 text-amber-500" /> Supplier discovery
          </h1>
          <p className="mt-1 text-sm text-neutral-400">
            What Zenitsu has read from supplier sources. Listed prices belong to the source and are never converted.
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-lg border border-neutral-700 px-3 py-2 text-sm hover:bg-neutral-800 disabled:opacity-50"
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Refresh
        </button>
      </header>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      {data?.setup_required && (
        <div className="rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200">
          The supplier tables are not in the database yet. Apply{" "}
          <code className="rounded bg-black/30 px-1">{data.migration}</code> to your Supabase project, then refresh.
        </div>
      )}

      {/* Sources + crawl controls */}
      <section className="grid gap-3 sm:grid-cols-2">
        {(data?.sources ?? []).map((source) => (
          <div key={source.id} className="rounded-xl border border-neutral-800 bg-neutral-900/60 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{source.label}</span>
              <span
                className={`rounded-full px-2 py-0.5 text-xs ${
                  source.configured ? "bg-emerald-900/60 text-emerald-300" : "bg-neutral-800 text-neutral-400"
                }`}
              >
                {source.configured ? "configured" : "not configured"}
              </span>
            </div>
            {!source.configured && source.reason && <p className="mt-2 text-xs text-neutral-400">{source.reason}</p>}
            <button
              onClick={() => void runCrawl(source)}
              disabled={busy === `crawl:${source.id}` || loading}
              className="mt-3 inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-sm font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              {busy === `crawl:${source.id}` ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Truck className="h-4 w-4" />
              )}
              Discover products
            </button>
          </div>
        ))}
      </section>

      {/* Search */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-500" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter discovered products by name…"
          className="w-full rounded-lg border border-neutral-700 bg-neutral-900 py-2 pl-9 pr-3 text-sm"
        />
      </div>

      {/* Discovered products */}
      <section className="space-y-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-neutral-400">
          Discovered products ({filtered.length})
        </h2>
        {filtered.length === 0 && !loading && (
          <p className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4 text-sm text-neutral-400">
            Nothing discovered yet. Run a discovery above, or ask Zenitsu to look for a product.
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((product) => (
            <article key={product.id} className="flex gap-3 rounded-xl border border-neutral-800 bg-neutral-900/60 p-3">
              {product.images?.[0] ? (
                <img src={product.images[0]} alt="" className="h-16 w-16 shrink-0 rounded-lg object-cover" />
              ) : (
                <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-neutral-800 text-neutral-600">
                  <Factory className="h-6 w-6" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-sm font-medium">{product.name}</p>
                <p className="mt-1 text-xs text-amber-400">{product.price_label}</p>
                <p className="mt-1 truncate text-xs text-neutral-400">
                  {product.supplier?.name ?? "supplier not stated"}
                  {product.supplier?.country ? ` · ${product.supplier.country}` : ""}
                  {product.supplier?.nigeria_verified ? " · 🇳🇬 verified" : ""}
                </p>
                <p className="mt-1 text-[11px] text-neutral-500">
                  {product.source} · seen {relTime(product.last_seen_at)}
                </p>
                {product.source_url && (
                  <a
                    href={product.source_url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="mt-1 inline-block text-[11px] text-blue-400 hover:underline"
                  >
                    View source listing
                  </a>
                )}
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* Import candidates */}
      <section className="space-y-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-neutral-400">
          Import candidates ({(data?.candidates ?? []).filter((c) => c.status === "pending").length} pending)
        </h2>
        {(data?.candidates ?? []).length === 0 && !loading && (
          <p className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4 text-sm text-neutral-400">
            No import candidates. Ask Zenitsu to prepare one from a discovered product.
          </p>
        )}
        <div className="space-y-2">
          {(data?.candidates ?? []).map((candidate) => (
            <div
              key={candidate.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-neutral-800 bg-neutral-900/60 p-3"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium">{candidate.sp?.name ?? "Supplier product"}</p>
                <p className="text-xs text-neutral-400">
                  {candidate.sp?.price != null
                    ? `${candidate.sp.currency ?? "amount"} ${candidate.sp.price}${candidate.sp.currency ? "" : " (currency not stated)"}`
                    : "price not published"}{" "}
                  · {candidate.sp?.source}
                </p>
                <p className="mt-1 text-[11px] text-neutral-500">
                  {candidate.status} · created {relTime(candidate.created_at)}
                  {candidate.approval_id ? " · request raised" : ""}
                </p>
              </div>
              {candidate.status === "pending" && (
                <div className="flex gap-2">
                  <button
                    onClick={() => void decide(candidate, true)}
                    disabled={busy === `decide:${candidate.id}`}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-sm hover:bg-emerald-600 disabled:opacity-50"
                  >
                    {busy === `decide:${candidate.id}` ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Check className="h-4 w-4" />
                    )}{" "}
                    Approve
                  </button>
                  <button
                    onClick={() => void decide(candidate, false)}
                    disabled={busy === `decide:${candidate.id}`}
                    className="inline-flex items-center gap-1 rounded-lg border border-neutral-700 px-3 py-1.5 text-sm hover:bg-neutral-800 disabled:opacity-50"
                  >
                    <X className="h-4 w-4" /> Reject
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Crawl activity */}
      <section className="space-y-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-neutral-400">Recent discovery runs</h2>
        {(data?.activity ?? []).length === 0 && !loading ? (
          <p className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-4 text-sm text-neutral-400">
            No runs recorded yet. Every run is logged here, including ones that found nothing.
          </p>
        ) : (
          <ul className="space-y-1">
            {(data?.activity ?? []).map((run, index) => (
              <li
                key={index}
                className="flex items-start justify-between gap-3 rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 text-sm"
              >
                <div>
                  <span
                    className={`mr-2 rounded px-1.5 py-0.5 text-xs ${
                      run.status === "ok"
                        ? "bg-emerald-900/60 text-emerald-300"
                        : run.status === "not_configured"
                          ? "bg-neutral-800 text-neutral-300"
                          : "bg-red-900/60 text-red-300"
                    }`}
                  >
                    {run.status}
                  </span>
                  <span className="text-neutral-300">{run.message}</span>
                </div>
                <span className="shrink-0 text-xs text-neutral-500">{relTime(run.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
