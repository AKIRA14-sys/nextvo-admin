"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, Eye, MessageCircle, Package, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { STOREFRONT_URL, SUPABASE_CONFIGURED, SUPABASE_URL } from "@/lib/supabase/config";
import { formatMoney, safeError } from "@/lib/format";
import { createRefreshQueue } from "@/lib/refresh-queue";
import { PRODUCT_IMAGE_BUCKET, collectProductStoragePaths } from "@/lib/product-storage-paths";
import { applyPercentChange, validateBulkPrice, validateBulkStock } from "@/lib/margin";
import { removeAdminProductVideo } from "@/lib/product-video-client";

// The private source metadata is deleted by the RPC cascade, so it is read
// before the delete (and tolerated as absent if the Admin SQL is not applied).
async function readPrivateImageSource(
  db: ReturnType<typeof getSupabaseBrowserClient>,
  productId: string,
): Promise<unknown> {
  const { data, error } = await db
    .from("nextvo_admin_product_details")
    .select("source_image_urls")
    .eq("product_id", productId)
    .maybeSingle();
  return error ? [] : (data?.source_image_urls ?? []);
}

type Product = {
  id: string;
  slug: string;
  name: string;
  price_ngn: number;
  compare_at_price_ngn: number | null;
  image_url: string | null;
  stock_quantity: number;
  active: boolean;
  created_at: string;
  currency_code: string;
  brand: string | null;
  is_problem_solving: boolean;
  problem_solving_subcategory_id: string | null;
};
type Details = { product_id: string; status: string };
const filters = ["All", "Published", "Draft", "Unpublished", "Unavailable", "Out of stock"];

export default function ProductsPage() {
  const [products, setProducts] = useState<Product[]>([]);
  const [details, setDetails] = useState<Record<string, Details>>({});
  const [filter, setFilter] = useState("All");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [missingSetup, setMissingSetup] = useState(false);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkPercent, setBulkPercent] = useState("10");
  const [bulkStock, setBulkStock] = useState("0");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkNotice, setBulkNotice] = useState("");
  const loadId = useRef(0);
  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setLoading(false);
      return;
    }
    const requestId = ++loadId.current;
    setLoading(true);
    setError("");
    try {
      const db = getSupabaseBrowserClient();
      const start = page * 50;
      const { data, error: queryError } = await db
        .from("products")
        .select(
          "id,slug,name,price_ngn,compare_at_price_ngn,image_url,stock_quantity,active,created_at,currency_code,brand,is_problem_solving,problem_solving_subcategory_id",
        )
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(start, start + 50);
      if (requestId !== loadId.current) return;
      if (queryError) throw queryError;
      const rows = ((data || []) as Product[]).slice(0, 50);
      let privateDetails: Record<string, Details> = {};
      let missing = false;
      if (rows.length) {
        const result = await db
          .from("nextvo_admin_product_details")
          .select("product_id,status")
          .in(
            "product_id",
            rows.map((product) => product.id),
          );
        if (requestId !== loadId.current) return;
        missing = Boolean(result.error);
        if (!missing)
          privateDetails = Object.fromEntries(
            ((result.data || []) as Details[]).map((detail) => [detail.product_id, detail]),
          );
      }
      setProducts(rows);
      setHasMore((data || []).length > 50);
      setDetails(privateDetails);
      setMissingSetup(missing);
    } catch (caught) {
      if (requestId === loadId.current)
        setError(`Catalogue refresh failed; displayed records may be older. ${safeError(caught)}`);
    } finally {
      if (requestId === loadId.current) setLoading(false);
    }
  }, [page]);
  const refresh = useMemo(() => createRefreshQueue(load), [load]);
  useEffect(() => {
    refresh.activate();
    void refresh.run();
    const requestCounter = loadId;
    if (!SUPABASE_CONFIGURED) return () => refresh.dispose();
    const db = getSupabaseBrowserClient();
    const schedule = () => {
      if (document.visibilityState === "visible") refresh.schedule();
    };
    const channel = db
      .channel("products-list-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "products" }, schedule)
      .on("postgres_changes", { event: "*", schema: "public", table: "nextvo_admin_product_details" }, schedule)
      .subscribe();
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      refresh.dispose();
      ++requestCounter.current;
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
      void db.removeChannel(channel);
    };
  }, [refresh]);
  const shown = useMemo(
    () =>
      products.filter((p) => {
        const status = details[p.id]?.status || (p.active ? "published" : "unpublished");
        const matched = !search || `${p.name} ${p.slug} ${p.brand || ""}`.toLowerCase().includes(search.toLowerCase());
        const byFilter =
          filter === "All" ||
          (filter === "Published" && status === "published") ||
          (filter === "Draft" && status === "draft") ||
          (filter === "Unpublished" && status === "unpublished") ||
          (filter === "Unavailable" && status === "unavailable") ||
          (filter === "Out of stock" && p.stock_quantity <= 0);
        return matched && byFilter;
      }),
    [products, details, filter, search],
  );
  async function toggle(p: Product) {
    const next = p.active ? "unpublished" : "published";
    setBusy(p.id);
    setError("");
    try {
      const { error } = await getSupabaseBrowserClient().rpc("nextvo_admin_set_product_status", {
        p_product_id: p.id,
        p_status: next,
      });
      if (error) throw error;
      setProducts((rows) => rows.map((row) => (row.id === p.id ? { ...row, active: next === "published" } : row)));
      setDetails((current) => ({ ...current, [p.id]: { product_id: p.id, status: next } }));
      refresh.schedule();
    } catch (caught) {
      setError(`No status change was confirmed: ${safeError(caught)}`);
    } finally {
      setBusy(null);
    }
  }
  async function remove(p: Product) {
    if (
      !window.confirm(
        `Permanently delete “${p.name}”? This also removes its variants, image records and stored image files. This cannot be undone.`,
      )
    )
      return;
    setBusy(p.id);
    setError("");
    const db = getSupabaseBrowserClient();
    try {
      // Private metadata is read BEFORE the delete: the RPC cascade removes the
      // row, and its background renditions are only discoverable from it.
      const privateSource = await readPrivateImageSource(db, p.id);
      const { data: videoPathData, error: videoPathError } = await db.rpc("nextvo_admin_product_video_storage_paths", {
        p_product_id: p.id,
      });
      if (videoPathError)
        throw new Error(`Could not read private video files before deletion: ${safeError(videoPathError)}`);
      const videoPaths = ((videoPathData || []) as unknown[]).filter(
        (path): path is string => typeof path === "string",
      );

      // Row deletion and cascade go through an Admin RPC: DELETE is deliberately
      // not granted on catalogue tables to any authenticated user, and the RPC
      // returns the image URLs that were attached to the product.
      const { data: deletedPaths, error } = await db.rpc("nextvo_admin_delete_product", { p_product_id: p.id });
      if (error) throw error;

      const paths = collectProductStoragePaths(
        [...((deletedPaths || []) as unknown[]), p.image_url],
        privateSource,
        SUPABASE_URL,
        PRODUCT_IMAGE_BUCKET,
      );

      if (paths.length) {
        const { error: storageError } = await db.storage.from(PRODUCT_IMAGE_BUCKET).remove(paths);
        if (storageError) {
          setError(
            `The product row was deleted, but ${paths.length} stored image(s) could not be removed. ` +
              `They are no longer referenced and can be cleaned up in Supabase Storage. ${safeError(storageError)}`,
          );
        }
      }
      const videoCleanup = await Promise.allSettled(videoPaths.map((path) => removeAdminProductVideo(path)));
      if (videoCleanup.some((result) => result.status === "rejected")) {
        setError("The product was deleted, but one or more private video files could not be removed from Storage.");
      }
      await load();
    } catch (e) {
      setError(safeError(e));
    } finally {
      setBusy(null);
    }
  }
  async function copyLink(p: Product) {
    const href = `${STOREFRONT_URL}/products/${p.slug}`;
    if (!STOREFRONT_URL) {
      setError("Set NEXT_PUBLIC_STOREFRONT_URL in the Admin deployment to enable product sharing.");
      return;
    }
    try {
      await navigator.clipboard.writeText(href);
    } catch {
      setError("Could not access clipboard. Copy the product URL from the edit screen instead.");
    }
  }
  /**
   * Bulk actions are one RPC each instead of N updates: 200 products over a phone
   * connection is 200 round trips otherwise. Selection is cleared afterwards so a
   * second click cannot re-apply the change to the same rows.
   */
  async function runBulk(kind: "price" | "publish" | "unpublish" | "stock") {
    const ids = [...selected];
    if (!ids.length) return;
    setError("");
    setBulkNotice("");
    const confirmText =
      kind === "price"
        ? `Change the price of ${ids.length} product(s) by ${bulkPercent}%?`
        : kind === "stock"
          ? `Set stock of ${ids.length} product(s) to ${bulkStock}?`
          : `${kind === "publish" ? "Publish" : "Unpublish"} ${ids.length} product(s)?`;
    if (!window.confirm(confirmText)) return;

    setBulkBusy(true);
    try {
      const db = getSupabaseBrowserClient();
      const { data, error: rpcError } =
        kind === "price"
          ? await (() => {
              const percent = Number(bulkPercent);
              const invalid = validateBulkPrice(percent);
              if (invalid) throw new Error(invalid);
              return db.rpc("nextvo_admin_bulk_price", { p_ids: ids, p_percent: percent, p_round_to: 50 });
            })()
          : kind === "stock"
            ? await (() => {
                const quantity = Number(bulkStock);
                const invalid = validateBulkStock(quantity);
                if (invalid) throw new Error(invalid);
                return db.rpc("nextvo_admin_bulk_stock", { p_ids: ids, p_quantity: quantity });
              })()
            : await db.rpc("nextvo_admin_bulk_publication", {
                p_ids: ids,
                p_status: kind === "publish" ? "published" : "draft",
              });
      if (rpcError) throw rpcError;
      setBulkNotice(`${data ?? ids.length} product(s) updated.`);
      setSelected(new Set());
      await load();
    } catch (caught) {
      setError(`Bulk update failed; nothing was changed. ${safeError(caught)}`);
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">SHARED CATALOGUE</div>
          <h1>Products</h1>
          <p>Manage real NEXTVO catalogue records. Publishing controls public visibility.</p>
        </div>
        <div className="actions">
          <button className="button ghost" onClick={() => void refresh.run()} disabled={loading}>
            <RefreshCw size={15} />
            Refresh
          </button>
          <Link href="/products/new" className="button primary">
            <Plus size={15} />
            Add product
          </Link>
        </div>
      </div>
      {!SUPABASE_CONFIGURED && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <Package size={17} />
          <div>
            Connect Supabase in Vercel to read and manage the shared product catalogue. No placeholder products are
            included.
          </div>
        </div>
      )}
      {missingSetup && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          <Package size={17} />
          <div>
            Private publishing details are unavailable. Apply <code>supabase/admin-setup.sql</code> to enable draft and
            unpublished tracking.
          </div>
        </div>
      )}
      {error && (
        <div className="notice error" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}
      {selected.size > 0 && (
        <div className="card" style={{ padding: 12, marginBottom: 16 }}>
          <div className="section-title" style={{ padding: "0 4px 8px" }}>
            <h2>{selected.size} selected</h2>
            <button className="button small ghost" onClick={() => setSelected(new Set())}>
              Clear
            </button>
          </div>
          <div className="form-grid">
            <div className="field">
              <label>Price change (%)</label>
              <input
                className="input"
                inputMode="decimal"
                value={bulkPercent}
                onChange={(event) => setBulkPercent(event.target.value)}
              />
              <p className="field-note">
                Rounded to ₦50.{" "}
                {shown[0]
                  ? `₦${shown[0].price_ngn} → ₦${applyPercentChange(shown[0].price_ngn, Number(bulkPercent) || 0)}`
                  : ""}
              </p>
              <button className="button small" disabled={bulkBusy} onClick={() => void runBulk("price")}>
                Apply to selected
              </button>
            </div>
            <div className="field">
              <label>Set stock to</label>
              <input
                className="input"
                inputMode="numeric"
                value={bulkStock}
                onChange={(event) => setBulkStock(event.target.value)}
              />
              <p className="field-note">Recorded in stock history per product.</p>
              <button className="button small" disabled={bulkBusy} onClick={() => void runBulk("stock")}>
                Apply to selected
              </button>
            </div>
            <div className="field">
              <label>Publication</label>
              <div className="actions" style={{ marginTop: 8 }}>
                <button className="button small" disabled={bulkBusy} onClick={() => void runBulk("publish")}>
                  Publish
                </button>
                <button className="button small ghost" disabled={bulkBusy} onClick={() => void runBulk("unpublish")}>
                  Unpublish
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {bulkNotice && (
        <div className="notice" style={{ marginBottom: 16 }}>
          <Package size={17} />
          <div>{bulkNotice}</div>
        </div>
      )}
      <div className="toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            className="input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name or slug…"
          />
        </div>
        <div className="pill-row">
          {filters.map((f) => (
            <button className={`pill${filter === f ? " active" : ""}`} key={f} onClick={() => setFilter(f)}>
              {f}
            </button>
          ))}
        </div>
      </div>
      <div className="card" style={{ padding: 12 }}>
        <div className="section-title" style={{ padding: "4px 6px 7px" }}>
          <h2>{loading ? "Loading catalogue…" : `${shown.length} product${shown.length === 1 ? "" : "s"}`}</h2>
          <span className="tag">Page {page + 1} · filters/search on this page only</span>
        </div>
        {shown.length ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 34 }}>
                    <input
                      type="checkbox"
                      aria-label="Select all products on this page"
                      checked={shown.length > 0 && shown.every((p) => selected.has(p.id))}
                      onChange={(event) =>
                        setSelected(event.target.checked ? new Set(shown.map((p) => p.id)) : new Set())
                      }
                    />
                  </th>
                  <th>Product</th>
                  <th>Price</th>
                  <th>Stock</th>
                  <th>Status</th>
                  <th>Share / actions</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => {
                  const status = details[p.id]?.status || (p.active ? "published" : "unpublished");
                  const statusTone = status === "published" ? "green" : status === "unavailable" ? "red" : "amber";
                  const href = STOREFRONT_URL ? `${STOREFRONT_URL}/products/${p.slug}` : "";
                  return (
                    <tr key={p.id}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${p.name}`}
                          checked={selected.has(p.id)}
                          onChange={(event) =>
                            setSelected((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(p.id);
                              else next.delete(p.id);
                              return next;
                            })
                          }
                        />
                      </td>
                      <td data-label="Product">
                        <div className="product-cell">
                          {p.image_url ? (
                            <img className="product-thumb" src={p.image_url} alt="" />
                          ) : (
                            <div className="product-thumb empty">
                              <Package size={17} />
                            </div>
                          )}
                          <div>
                            <Link href={`/products/${p.id}`}>
                              <b>{p.name}</b>
                            </Link>
                            <div className="tag">{p.slug}</div>
                            {p.is_problem_solving && <div className="tag">Problem-Solving Finds</div>}
                          </div>
                        </div>
                      </td>
                      <td data-label="Price" className="money">
                        {formatMoney(p.price_ngn, p.currency_code)}
                        {p.compare_at_price_ngn !== null && p.compare_at_price_ngn > p.price_ngn ? (
                          <div className="tag" style={{ textDecoration: "line-through" }}>
                            {formatMoney(p.compare_at_price_ngn, p.currency_code)}
                          </div>
                        ) : null}
                      </td>
                      <td data-label="Stock">{p.stock_quantity ?? 0}</td>
                      <td data-label="Status">
                        <span className={`status-badge ${statusTone}`}>{status}</span>
                      </td>
                      <td data-label="Actions">
                        <div className="actions">
                          <Link className="button small" href={`/products/${p.id}`} aria-label="Edit product">
                            <Eye size={14} />
                            Edit
                          </Link>
                          <button className="button small" disabled={busy === p.id} onClick={() => toggle(p)}>
                            {busy === p.id ? "Saving…" : p.active ? "Unpublish" : "Publish"}
                          </button>
                          {href && (
                            <>
                              <button
                                className="button small ghost"
                                onClick={() => copyLink(p)}
                                title="Copy storefront link"
                              >
                                <Copy size={14} />
                              </button>
                              <a
                                className="button small ghost"
                                href={`https://wa.me/?text=${encodeURIComponent(`${p.name} — ${href}`)}`}
                                target="_blank"
                                rel="noreferrer"
                                aria-label="Share on WhatsApp"
                              >
                                <MessageCircle size={14} />
                              </a>
                              <a
                                className="button small ghost"
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                aria-label="Preview product"
                              >
                                <ExternalLink size={14} />
                              </a>
                            </>
                          )}
                          {!p.active && (
                            <button
                              className="button small danger"
                              onClick={() => remove(p)}
                              aria-label="Delete product"
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-state">
            <div className="empty-icon">
              <Package size={20} />
            </div>
            <strong>
              {loading
                ? "Loading catalogue…"
                : search || filter !== "All"
                  ? "No matching products on this page"
                  : "No products yet"}
            </strong>
            <p>
              {loading
                ? "Reading the shared store catalogue."
                : search || filter !== "All"
                  ? "Try another search or status filter, or browse another page."
                  : "Start building the catalogue with your first real product. No sample inventory is shown."}
            </p>
            {!loading && !products.length && (
              <Link href="/products/new" className="button primary" style={{ marginTop: 10 }}>
                <Plus size={15} />
                Add product
              </Link>
            )}
          </div>
        )}
        <div className="actions" style={{ justifyContent: "flex-end", marginTop: 12 }}>
          <button
            className="button small"
            disabled={loading || page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            Previous page
          </button>
          <button className="button small" disabled={loading || !hasMore} onClick={() => setPage((p) => p + 1)}>
            Next page
          </button>
        </div>
      </div>
    </>
  );
}
