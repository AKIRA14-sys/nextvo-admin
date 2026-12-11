import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * Supplier intelligence against a real Postgres.
 *
 * What these tests are for:
 *
 * 1. The tables, constraints and policies behave the way the service assumes — in
 *    particular the dedupe keys and the "admins only" boundary on supplier costs.
 * 2. The crawler rate limit counts real runs and refuses when it should.
 * 3. The migration is genuinely reversible: the down file removes exactly what the up
 *    file created, and the up file applies again afterwards. A migration that cannot
 *    be rolled back is a migration nobody can safely apply.
 */

let h: Harness;

const ADMIN = "44444444-4444-4444-8444-444444444444";
const CUSTOMER = "55555555-5555-4555-8555-555555555555";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", CUSTOMER, sql, params, {});

const MIGRATION = "20261211100000_nextvo_zenitsu_supplier_intelligence.sql";

before(async () => {
  h = await createHarness();
  await h.raw(`insert into auth.users (id, email) values ($1, 'owner@nextvo.test'), ($2, 'shopper@nextvo.test')`, [
    ADMIN,
    CUSTOMER,
  ]);
});

after(async () => {
  await h?.close();
});

test("the seeded supplier sources exist and are idempotent", async () => {
  const rows = await asAdmin<{ key: string; enabled: boolean }>(
    `select key, enabled from nextvo_supplier_sources order by key`,
  );
  assert.deepEqual(
    rows.map((row) => row.key),
    ["ebizan", "international"],
  );

  // Re-running the seed must not reset an owner's configuration.
  await asAdmin(
    `insert into nextvo_supplier_sources (key, label, kind, enabled) values ('ebizan', 'changed', 'local', false)
     on conflict (key) do nothing`,
  );
  const ebizan = await asAdmin<{ label: string; enabled: boolean }>(
    `select label, enabled from nextvo_supplier_sources where key = 'ebizan'`,
  );
  assert.equal(ebizan[0].enabled, true, "the seed never overwrites an existing row");
});

test("supplier and listing rows dedupe on their source keys", async () => {
  const insertSupplier = `
    insert into nextvo_suppliers (source_platform, source_key, name, location)
    values ('ebizan', 'ebizan.com/stores/benmark', 'BenMark', 'Allen Avenue, Ikeja Lagos')
    on conflict (source_platform, source_key)
    do update set last_checked_at = now(), name = excluded.name
    returning id, (xmax = 0) as inserted`;
  const first = await asAdmin<{ id: string; inserted: boolean }>(insertSupplier);
  assert.equal(first[0].inserted, true);

  const second = await asAdmin<{ id: string; inserted: boolean }>(insertSupplier);
  assert.equal(second[0].inserted, false, "the second crawl updates the same seller");
  assert.equal(second[0].id, first[0].id);

  const count = await asAdmin<{ n: string }>(
    `select count(*)::text as n from nextvo_suppliers where source_platform = 'ebizan'`,
  );
  assert.equal(count[0].n, "1");
});

test("a product row carries price, currency, stock and signals without inventing any of them", async () => {
  const supplier = await asAdmin<{ id: string }>(
    `select id from nextvo_suppliers where source_key = 'ebizan.com/stores/benmark'`,
  );
  const rows = await asAdmin<{ id: string; price: string | null; stock_status: string }>(
    `insert into nextvo_supplier_products
       (supplier_id, source_platform, source_key, name, price, currency, stock_status, signals, source_url)
     values ($1, 'ebizan', 'ebizan.com/stores/benmark/apple-magic-keyboard', 'Apple Magic Keyboard', 273400, 'NGN',
             'in_stock', '{"evidence": "published on the listing page"}'::jsonb,
             'https://www.ebizan.com/stores/benmark/apple-magic-keyboard')
     on conflict (source_platform, source_key)
     do update set price = excluded.price, last_discovered_at = now()
     returning id, price, stock_status`,
    [supplier[0].id],
  );
  assert.equal(rows[0].price, "273400.00");
  assert.equal(rows[0].stock_status, "in_stock");
});

test("supplier data is invisible to a customer account", async () => {
  const suppliers = await asCustomer(`select id from nextvo_suppliers`);
  assert.equal(suppliers.length, 0, "RLS must hide supplier costs from a customer");
  const products = await asCustomer(`select id from nextvo_supplier_products`);
  assert.equal(products.length, 0);
  const reviews = await asCustomer(`select id from nextvo_product_import_reviews`);
  assert.equal(reviews.length, 0);
});

test("the crawler rate limit refuses once the window is full", async () => {
  // The function counts runs already recorded in `nextvo_crawler_runs` — the service
  // checks first and then inserts its run row, so each simulated run both asks and
  // then occupies the window. Ten fit; the eleventh is refused.
  const allowed: boolean[] = [];
  for (let i = 0; i < 11; i += 1) {
    const rows = await asAdmin<{ allowed: boolean }>(`select nextvo_crawler_rate_allow('ebizan', 10, 3600) as allowed`);
    allowed.push(rows[0].allowed);
    if (rows[0].allowed) {
      await asAdmin(`insert into nextvo_crawler_runs (source, status) values ('ebizan', 'completed')`);
    }
  }
  assert.equal(allowed.filter(Boolean).length, 10, "exactly ten runs fit in the window");
  assert.equal(allowed[10], false, "the eleventh is refused");

  // A different source has its own window.
  const other = await asAdmin<{ allowed: boolean }>(
    `select nextvo_crawler_rate_allow('international', 10, 3600) as allowed`,
  );
  assert.equal(other[0].allowed, true);

  // A customer cannot consume anyone's quota.
  await assert.rejects(
    () => asCustomer(`select nextvo_crawler_rate_allow('ebizan', 10, 3600)`),
    /Administrator access required/,
  );
});

test("crawler runs record refusals as well as successes", async () => {
  const rows = await asAdmin<{ id: number; status: string }>(
    `insert into nextvo_crawler_runs (source, query, status, error)
     values ('ebizan', 'keyboards', 'refused', 'robots.txt on www.ebizan.com disallows /marketplace')
     returning id, status`,
  );
  assert.equal(rows[0].status, "refused");
  const read = await asCustomer<{ n: string }>(`select count(*)::text as n from nextvo_crawler_runs`);
  assert.equal(read[0].n, "0", "activity is admin-only too");
});

test("one pending import candidate per source product, decided by status", async () => {
  const insert = (key: string) =>
    asAdmin<{ id: string }>(
      `insert into nextvo_product_import_reviews (candidate_key, status, product, supplier)
       values ($1, 'pending', '{"name": "Widget"}'::jsonb, '{"name": "BenMark"}'::jsonb)
       returning id`,
      [key],
    );

  const first = await insert("listing-1");
  assert.ok(first[0].id);

  // A second prepare for the same listing must be an update, not a second row: the
  // partial unique index only covers `pending` rows.
  await assert.rejects(() => insert("listing-1"), /duplicate key|unique/);

  await asAdmin(`update nextvo_product_import_reviews set status = 'handed_off' where id = $1`, [first[0].id]);
  const afterDecision = await insert("listing-1");
  assert.ok(afterDecision[0].id, "a decided candidate frees its key for a new prepare");
});

// ---------------------------------------------------------------------------------------
// Reversibility
// ---------------------------------------------------------------------------------------

test("the migration rolls back cleanly and applies again", async () => {
  const upSql = readFileSync(join(process.cwd(), "supabase", "migrations", MIGRATION), "utf8");
  const downSql = readFileSync(
    join(process.cwd(), "supabase", "migrations", "down", `${MIGRATION.replace(/\.sql$/, ".down.sql")}`),
    "utf8",
  );

  const before = await h.raw<{ present: string }>(`select to_regclass('public.nextvo_crawler_runs')::text as present`);
  // to_regclass renders the name unqualified when it is on the search path.
  assert.equal(before[0].present, "nextvo_crawler_runs", "the table exists before rollback");

  await h.db.exec(downSql);

  const gone = await h.raw<{ present: string | null }>(`select to_regclass('public.nextvo_crawler_runs') as present`);
  assert.equal(gone[0].present, null, "the down file removed the tables");
  for (const table of [
    "nextvo_supplier_sources",
    "nextvo_suppliers",
    "nextvo_supplier_products",
    "nextvo_product_research",
    "nextvo_product_matches",
    "nextvo_product_import_reviews",
  ]) {
    const rows = await h.raw<{ present: string | null }>(`select to_regclass('public.${table}') as present`);
    assert.equal(rows[0].present, null, `${table} should be gone`);
  }
  const fn = await h.raw<{ present: string | null }>(
    `select proname as present from pg_proc where proname = 'nextvo_crawler_rate_allow'`,
  );
  assert.equal(fn[0]?.present ?? null, null, "the rate-limit function should be gone");

  await h.db.exec(upSql);

  const restored = await h.raw<{ present: string }>(
    `select to_regclass('public.nextvo_crawler_runs')::text as present`,
  );
  assert.equal(restored[0].present, "nextvo_crawler_runs", "the up file applies again after a rollback");
  const seeded = await asAdmin<{ n: string }>(`select count(*)::text as n from nextvo_supplier_sources`);
  assert.equal(seeded[0].n, "2", "the seed is idempotent across a re-apply");
});
