import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAuthorizedAdmin } from "../src/lib/supabase/config";
import { resolveProductStatus, validateSupplierCost } from "../src/lib/product-domain";
import { sniffProductImageMime, validateProductImage } from "../src/lib/image-validation";
import {
  assertAllowedRemoteUrl,
  fetchPublicResource,
  isPublicInternetAddress,
} from "../src/lib/server/safe-remote-fetch";

const testBytes = (values: number[]) => new Uint8Array(values);
const fetchOptions = {
  maxBytes: 1024,
  timeoutMs: 3000,
  maxRedirects: 2,
  accept: "text/html,application/xhtml+xml",
  userAgent: "NEXTVO-test",
};

test("admin authorization trusts only app_metadata role claims", () => {
  assert.equal(isAuthorizedAdmin({ app_metadata: { role: "super_admin" } }), true);
  assert.equal(isAuthorizedAdmin({ app_metadata: { role: "admin" } }), true);
  assert.equal(isAuthorizedAdmin({ app_metadata: { is_admin: true } }), true);
  assert.equal(isAuthorizedAdmin({ app_metadata: { role: "customer" } }), false);
  assert.equal(isAuthorizedAdmin({ user_metadata: { role: "super_admin" } } as never), false);
  assert.equal(isAuthorizedAdmin(null), false);
});

test("Save Draft always drafts; Publish always publishes; Save changes preserves status", () => {
  assert.equal(resolveProductStatus("draft", "published", false), "draft");
  assert.equal(resolveProductStatus("draft", "unavailable", false), "draft");
  assert.equal(resolveProductStatus("published", "draft", true), "published");
  assert.equal(resolveProductStatus("current", "published", false), "published");
  assert.equal(resolveProductStatus("current", "unavailable", false), "unavailable");
  assert.equal(resolveProductStatus("current", "", true), "draft");
});

test("a supplier currency never becomes the NGN selling price", () => {
  // The importer leaves price_ngn blank; only the supplier reference carries a
  // foreign amount and currency. validateSupplierCost is the gate that persists it.
  for (const currency of ["USD", "GBP", "EUR", "NGN"]) {
    assert.deepEqual(validateSupplierCost("20.00", currency), { supplierPrice: 20, supplierCurrency: currency });
  }
  assert.throws(() => validateSupplierCost("20", ""), /three-letter code/);
  assert.throws(() => validateSupplierCost("-2", "USD"), /non-negative/);
  assert.equal(validateSupplierCost("", "").supplierPrice, null);
});

test("supported image signatures are recognized and mismatched declarations rejected", () => {
  assert.equal(sniffProductImageMime(testBytes([0xff, 0xd8, 0xff, 0x00])), "image/jpeg");
  assert.equal(sniffProductImageMime(testBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(
    sniffProductImageMime(testBytes([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    "image/webp",
  );
  assert.equal(
    sniffProductImageMime(testBytes([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])),
    "image/avif",
  );
  assert.throws(() => validateProductImage(testBytes([0xff, 0xd8, 0xff]), "image/png"), /does not match/);
  assert.equal(sniffProductImageMime(testBytes([1, 2, 3])), null);
});

test("SSRF filters reject private, loopback, link-local and special-use IPs", () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.2",
    "169.254.169.254",
    "::1",
    "fc00::1",
    "fe80::1",
    "192.0.2.1",
  ]) {
    assert.equal(isPublicInternetAddress(ip), false, ip);
  }
  assert.equal(isPublicInternetAddress("8.8.8.8"), true);
  assert.equal(isPublicInternetAddress("2606:4700:4700::1111"), true);
  for (const url of [
    "http://example.com",
    "https://user:secret@example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://example.com:8443",
  ]) {
    assert.throws(() => assertAllowedRemoteUrl(new URL(url)));
  }
  assert.equal(assertAllowedRemoteUrl(new URL("https://supplier.example/item")), "supplier.example");
});

test("safe fetch rejects a mixed public/private DNS answer before any HTTP request", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return new Response("ok");
  };
  try {
    await assert.rejects(
      fetchPublicResource(
        new URL("https://supplier.example/product"),
        fetchOptions,
        async () => [
          { address: "8.8.8.8", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
        fetcher,
      ),
      /blocked_destination/,
    );
    assert.equal(calls, 0);
  } finally {
    // Each test owns its injected transport; global fetch is never replaced.
  }
});

test("safe fetch revalidates redirect destinations and bounds downloaded bodies", async () => {
  let calls = 0;
  const redirectFetcher = async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
  };
  try {
    await assert.rejects(
      fetchPublicResource(
        new URL("https://supplier.example/product"),
        fetchOptions,
        async () => [{ address: "8.8.8.8", family: 4 }],
        redirectFetcher,
      ),
      /redirect_validation_failure|blocked_destination/,
    );
    assert.equal(calls, 1);
  } finally {
    // Each test owns its injected transport; global fetch is never replaced.
  }

  const sizeFetcher = async () => new Response(new Uint8Array(20), { headers: { "Content-Type": "text/html" } });
  try {
    await assert.rejects(
      fetchPublicResource(
        new URL("https://supplier.example/product"),
        { ...fetchOptions, maxBytes: 10 },
        async () => [{ address: "8.8.8.8", family: 4 }],
        sizeFetcher,
      ),
      /response_too_large/,
    );
  } finally {
    // Each test owns its injected transport; global fetch is never replaced.
  }

  const mimeFetcher = async () =>
    new Response("not actually html", { headers: { "Content-Type": "text/html-malicious" } });
  try {
    await assert.rejects(
      fetchPublicResource(
        new URL("https://supplier.example/product"),
        fetchOptions,
        async () => [{ address: "8.8.8.8", family: 4 }],
        mimeFetcher,
      ),
      /unsupported_page_format/,
    );
  } finally {
    // Each test owns its injected transport; global fetch is never replaced.
  }
});

test("Admin SQL fixes importer limits and protects image mutations and source metadata", () => {
  const sql = readFileSync(new URL("../supabase/admin-setup.sql", import.meta.url), "utf8");
  assert.match(sql, /p_window_seconds is distinct from 60 or p_max_requests is distinct from 10/i);
  assert.match(
    sql,
    /create policy "nextvo admins upload product images"[\s\S]*?for insert to authenticated[\s\S]*?with check \(bucket_id = ''product-images'' and public\.nextvo_is_admin\(\)\)/i,
  );
  assert.match(
    sql,
    /create policy "nextvo admins delete product images"[\s\S]*?for delete to authenticated[\s\S]*?using \(bucket_id = ''product-images'' and public\.nextvo_is_admin\(\)\)/i,
  );
  assert.match(sql, /source_image_urls jsonb not null default '\[\]'::jsonb/i);
  assert.match(sql, /source_image_urls=coalesce\(p_private -> 'source_image_urls'/i);
  assert.doesNotMatch(sql, /\bdrop\s+policy\b/i);
});

test("Admin SQL does not hand catalogue write privileges to every authenticated user", () => {
  const setup = readFileSync(new URL("../supabase/admin-setup.sql", import.meta.url), "utf8");
  const migration = readFileSync(
    new URL("../supabase/migrations/20261114125700_nextvo_private_product_source_metadata.sql", import.meta.url),
    "utf8",
  );

  // Blanket GRANT ALL / INSERT / UPDATE / DELETE on catalogue tables bypassed the
  // "RLS only" intent: permissive policies OR together, so one broad pre-existing
  // policy would reopen direct customer writes.
  // Only statements count: comments legitimately name the old privileges.
  const statementGrants = (sql: string) =>
    sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
  for (const sql of [setup, migration]) {
    // Table privileges only: "grant execute on function ..._delete_product" is fine.
    assert.doesNotMatch(statementGrants(sql), /grant\s+(?!execute)[^;]*\bdelete\b[^;]*\bto\s+authenticated/i);
  }
  assert.doesNotMatch(setup, /GRANT SELECT, INSERT, UPDATE, DELETE ON public\.%I TO authenticated/i);
  assert.match(setup, /GRANT INSERT \(%s\) ON public\.%I TO authenticated/);
  assert.match(setup, /GRANT UPDATE \(%s\) ON public\.%I TO authenticated/);

  // Functions that touch rows the caller cannot DELETE themselves must be definer
  // functions that check the admin claim first.
  assert.match(
    migration,
    /create or replace function public\.nextvo_admin_save_product\([\s\S]*?security definer[\s\S]*?nextvo_is_admin\(\)/i,
  );
  assert.match(setup, /create or replace function public\.nextvo_admin_delete_product[\s\S]*?nextvo_is_admin\(\)/i);
});

test("payment, audit and notification tables cannot be written from the browser", () => {
  const setup = readFileSync(new URL("../supabase/admin-setup.sql", import.meta.url), "utf8");
  const statements = setup
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");

  // The webhook runs with the service-role key. If `authenticated` could INSERT into the
  // ledger, an admin session could mint verified payments — which is the entire thing
  // the ledger exists to make impossible.
  assert.doesNotMatch(statements, /grant\s+[^;]*\binsert\b[^;]*on\s+public\.nextvo_verified_payments/i);
  assert.doesNotMatch(statements, /grant\s+[^;]*\binsert\b[^;]*on\s+public\.nextvo_notification_log/i);
  assert.doesNotMatch(statements, /grant\s+[^;]*\binsert\b[^;]*on\s+public\.nextvo_payment_events/i);
  assert.doesNotMatch(statements, /grant\s+[^;]*\bupdate\b[^;]*on\s+public\.nextvo_product_audit/i);
  // Auditing is only useful if it cannot be edited after the fact.
  assert.match(statements, /grant select on public\.nextvo_product_audit to authenticated/i);
  assert.match(setup, /alter table public\.nextvo_product_audit enable row level security/i);
  assert.match(setup, /alter table public\.nextvo_notification_log enable row level security/i);
});

test("bulk and margin functions are admin-guarded definer functions", () => {
  const setup = readFileSync(new URL("../supabase/admin-setup.sql", import.meta.url), "utf8");
  for (const fn of [
    "nextvo_admin_bulk_price",
    "nextvo_admin_bulk_publication",
    "nextvo_admin_bulk_stock",
    "nextvo_admin_order_for_notification",
    "nextvo_admin_margin_watch",
  ]) {
    const pattern = new RegExp(
      `create or replace function public\\.${fn}\\([\\s\\S]*?security definer[\\s\\S]*?nextvo_is_admin\\(\\)`,
      "i",
    );
    assert.match(setup, pattern, `${fn} must be a definer function that checks nextvo_is_admin()`);
  }
  // A margin report must never expose supplier cost to a non-admin.
  assert.match(setup, /nextvo_admin_margin_watch[\s\S]*?where public\.nextvo_is_admin\(\)/i);
});
