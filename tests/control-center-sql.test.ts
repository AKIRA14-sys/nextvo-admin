import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Shape checks for the Control Center migrations.
 *
 * These are not a substitute for running against Postgres, but they do lock in the two
 * things that would be security regressions: a shopper gaining write access to the
 * storefront tables, and an admin-only function losing its admin check.
 */

const read = (name: string) => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");

const SETTINGS_SQL = "20261205100000_nextvo_control_center_settings_orders.sql";
const REVIEWS_SQL = "20261205100100_nextvo_control_center_reviews_zones.sql";

/** Comment lines legitimately name privileges the statements no longer grant. */
function statements(sql: string) {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

/** Every admin write function must be a definer function guarded by nextvo_is_admin(). */
function assertGuardedDefiner(sql: string, fn: string) {
  const pattern = new RegExp(
    `create or replace function public\\.${fn}\\([\\s\\S]*?security definer[\\s\\S]*?nextvo_is_admin\\(\\)`,
    "i",
  );
  assert.match(sql, pattern, `${fn} must be a security definer function that checks nextvo_is_admin()`);
}

test("orders are granted back to the admin, scoped to columns and guarded by a policy", () => {
  const sql = statements(read(SETTINGS_SQL));
  const raw = read(SETTINGS_SQL);

  // The storefront revoked all access to orders; without both a grant AND a policy the
  // admin screens stay empty, because RLS filters rows the grant would otherwise allow.
  assert.match(sql, /grant select \([\s\S]*?\) on public\.orders to authenticated/i);
  assert.match(raw, /create policy "nextvo admins read orders"[\s\S]*?using \(public\.nextvo_is_admin\(\)\)/i);
  assert.match(raw, /create policy "nextvo admins read order items"[\s\S]*?using \(public\.nextvo_is_admin\(\)\)/i);
  assert.match(sql, /grant select \([\s\S]*?\) on public\.order_items to authenticated/i);

  // A blanket table grant would hand every future column to the admin surface by default.
  assert.doesNotMatch(sql, /grant select on public\.orders to authenticated/i);
  assert.doesNotMatch(sql, /grant all on public\.orders/i);
});

test("no migration grants a write on store settings, reviews or zones to shoppers", () => {
  for (const name of [SETTINGS_SQL, REVIEWS_SQL]) {
    const sql = statements(read(name));
    // `anon` must never be granted anything beyond SELECT.
    assert.doesNotMatch(sql, /grant\s+(?!select\b)[^;]*\bto\s+anon\b/i, `${name} grants a write to anon`);
    // `authenticated` may receive column-scoped UPDATEs, but never table-wide DML.
    assert.doesNotMatch(
      sql,
      /grant\s+(?:all|insert|update|delete)\b[^;(]*\bto\s+authenticated\b/i,
      `${name} grants table-level DML to authenticated`,
    );
    assert.doesNotMatch(sql, /grant\s+(?!select\b)[^;]*\bon\s+public\.store_reviews\b[^;]*to\s+authenticated/i);
  }
});

test("store settings are writable only through an allowlisted, admin-guarded function", () => {
  const sql = read(SETTINGS_SQL);
  assertGuardedDefiner(sql, "nextvo_admin_update_store_settings");

  // An allowlist is what stops the function becoming a generic "write any column" tool
  // if a sensitive column is added to the table later.
  assert.match(sql, /v_allowed text\[\] := array\[/i);
  assert.match(sql, /if not \(v_key = any\(v_allowed\)\) then/i);

  // The return-window pair is validated together because the table constraint is max >= min.
  assert.match(sql, /if v_max < v_min then raise exception/i);
  assert.match(sql, /first_orders_promo_limit < 0/i);
});

test("reviews cannot be published while they still read as placeholders", () => {
  const sql = read(REVIEWS_SQL);
  assertGuardedDefiner(sql, "nextvo_admin_save_review");

  // The whole point of the reviews manager is that no invented testimonial goes live.
  assert.match(sql, /if not v_placeholder and \(v_name like '\[%' or v_text like '\[%'\) then/i);
  assert.match(sql, /raise exception 'Replace the placeholder text before marking this a real buyer review'/i);

  // Reset restores the storefront's own wording, not new copy invented by the admin.
  assert.match(sql, /customer_name = '\[Customer Name\]'/);
  assert.match(sql, /customer_location = 'Ibadan \/ Nigeria'/);
  assert.match(sql, /is_placeholder = true/);
});

test("review and zone writes validate against the real table constraints", () => {
  const sql = read(REVIEWS_SQL);
  // slot_number between 1 and 50, rating 1-5.
  assert.match(sql, /p_slot_number not between 1 and 50/i);
  assert.match(sql, /p_rating not between 1 and 5/i);
  // shipping_zones has a partial unique index for one active fallback per country.
  assert.match(sql, /if exists \(\s*select 1 from public\.shipping_zones[\s\S]*?is_fallback and id <> v_row\.id/i);
  assert.match(sql, /maximum delivery days cannot be fewer than the minimum/i);
});

test("dispatch writes are narrow and guarded", () => {
  const sql = read(SETTINGS_SQL);
  assertGuardedDefiner(sql, "nextvo_admin_dispatch_order");
  // The dispatch form must not be able to rewrite payment state.
  assert.doesNotMatch(sql, /nextvo_admin_dispatch_order[\s\S]{0,2000}?payment_status = /i);
  assert.match(sql, /if p_status = 'shipped'[\s\S]*?assign a rider name/i);
  assert.match(sql, /v_pin !~ '\^\[0-9\]\{4\}\$'/i);
  // The balance token is a bearer credential; it must be generated server-side.
  assertGuardedDefiner(sql, "nextvo_admin_ensure_balance_token");
  assert.match(sql, /gen_random_bytes\(16\)/);
});

test("the storefront migration's own tables are not redefined", () => {
  const sql = read(SETTINGS_SQL) + read(REVIEWS_SQL);
  // Re-creating store_settings with different defaults would silently change checkout
  // behaviour for the storefront. This migration must only alter grants and policies.
  assert.doesNotMatch(sql, /create table if not exists public\.store_settings/i);
  assert.doesNotMatch(sql, /create table if not exists public\.store_reviews/i);
  assert.doesNotMatch(sql, /create table if not exists public\.shipping_zones/i);
  assert.doesNotMatch(sql, /create table if not exists public\.orders/i);
});
