import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Guards the write path for product_variants.
 *
 * A live product save failed with "permission denied for table product_variants". The
 * editor never touches that table directly: it calls nextvo_admin_save_product(), which
 * is SECURITY DEFINER. A denial there means the executing role could not write the
 * table, so the definer relationship and the owner's privileges are the things worth
 * asserting.
 */

const SETUP = readFileSync(new URL("../supabase/admin-setup.sql", import.meta.url), "utf8");
const REPAIR_SQL = "20261206120000_repair_product_variant_write_access.sql";
const REPAIR = readFileSync(new URL(`../supabase/migrations/${REPAIR_SQL}`, import.meta.url), "utf8");

/** Comment lines legitimately mention privileges the statements no longer grant. */
function statements(sql: string) {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

test("the save function is SECURITY DEFINER in the bootstrap script", () => {
  const body = SETUP.slice(SETUP.indexOf("create or replace function public.nextvo_admin_save_product"));
  const header = body.slice(0, body.indexOf("as $$"));
  assert.match(header, /security definer/);
  // Without a pinned search_path, a definer function can be hijacked by a shadow schema.
  assert.match(header, /set search_path = pg_catalog, public/);
});

test("the save function still refuses non-admins before touching any table", () => {
  const body = SETUP.slice(SETUP.indexOf("create or replace function public.nextvo_admin_save_product"));
  const upToFirstWrite = body.slice(0, body.indexOf("insert into public.products"));
  assert.match(upToFirstWrite, /nextvo_is_admin\(\)/);
  assert.match(upToFirstWrite, /raise exception 'Administrator access required'/);
});

test("variant rows are only written through the definer function", () => {
  // A direct INSERT/UPDATE in the editor would need table privileges the Admin
  // deliberately withholds, and would reintroduce this bug class.
  const editor = readFileSync(new URL("../src/app/(admin)/products/[id]/page.tsx", import.meta.url), "utf8");
  const directWrites = editor.match(/from\("product_variants"\)\s*\.(insert|update|upsert|delete)/g) ?? [];
  assert.deepEqual(directWrites, [], "the editor must write variants through the definer save RPC");
  assert.match(editor, /rpc\("nextvo_admin_save_product_with_preorder"/);
  assert.doesNotMatch(
    editor,
    /rpc\("nextvo_admin_save_product_preorder"/,
    "the editor must not use a second save request",
  );
  const transactionMigration = readFileSync(
    new URL("../supabase/migrations/20261227215457_nextvo_product_save_transaction_repair.sql", import.meta.url),
    "utf8",
  );
  assert.match(transactionMigration, /public\.nextvo_admin_save_product\(p_product, p_private, p_images, p_variants\)/);
});

test("the repair migration re-creates the function as a definer function", () => {
  const sql = statements(REPAIR);
  assert.match(sql, /create or replace function public\.nextvo_admin_save_product/);
  const header = sql.slice(sql.indexOf("create or replace function public.nextvo_admin_save_product"));
  assert.match(header.slice(0, header.indexOf("as $$")), /security definer/);
  assert.match(header.slice(0, header.indexOf("as $$")), /set search_path = pg_catalog, public/);
});

test("the repair pins the owner instead of inheriting whoever ran the script", () => {
  assert.match(
    statements(REPAIR),
    /alter function public\.nextvo_admin_save_product\(jsonb,jsonb,jsonb,jsonb\) owner to postgres/,
  );
});

test("the repair verifies the definer can actually write the table", () => {
  const sql = statements(REPAIR);
  // A definer function whose owner cannot write is still broken; the migration must
  // fail rather than leave the editor in that state.
  assert.match(sql, /has_table_privilege\(v_owner, 'public\.product_variants', 'INSERT'\)/);
  assert.match(sql, /raise exception[\s\S]*cannot write public\.product_variants/);
});

test("the repair grants nothing to anon", () => {
  const sql = statements(REPAIR).toLowerCase();
  const anonGrants = sql.match(/grant[^;]*\bto\b[^;]*\banon\b/g) ?? [];
  assert.deepEqual(anonGrants, [], "a repair must never widen shopper access");
  // And the admin guard is still inside the function body.
  assert.match(sql, /nextvo_is_admin\(\)/);
});

test("the repair is safe to re-run", () => {
  const sql = statements(REPAIR).toLowerCase();
  // create or replace, not create; grants are idempotent; no destructive statements.
  assert.match(sql, /create or replace function/);
  assert.ok(!/drop table|drop function|truncate/.test(sql), "a repair must not destroy anything");
});

test("the repair explains the cause it is fixing", () => {
  // Six months from now the reason must still be discoverable from the file itself.
  assert.match(REPAIR, /permission denied for table product_variants/);
  assert.match(REPAIR, /SECURITY DEFINER/);
});
