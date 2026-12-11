import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * The supplier-intelligence migration, against real Postgres.
 *
 * The failures these tests hold out are the ones a migration that has only been *read*
 * ships with:
 *
 *   - `anon` reading discovered listings (a data leak);
 *   - the upsert not being idempotent, so re-crawling duplicates every product;
 *   - the import decision being repeatable, so "approved" then "rejected" both stick;
 *   - a bare integer price with a null currency being coerced into something it is not.
 *
 * PGlite is real Postgres: same RLS, same triggers, same `xmax` semantics. It is not a
 * Supabase project, so `auth.uid()` reads a GUC exactly as the harness sets it.
 */

let h: Harness;
const ADMIN = "a0000000-0000-4000-8000-000000000001";
const STRANGER = "a0000000-0000-4000-8000-000000000002";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asStranger = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", STRANGER, sql, params, {});
const asAnon = <T>(sql: string, params: unknown[] = []) => h.as<T>("anon", null, sql, params);

async function upsertProduct(
  sourceProductId: string,
  overrides: Record<string, unknown> = {},
  supplier: Record<string, unknown> | null = {
    source_id: "s1",
    name: "Baoding Haorui Machinery Manufacturing Co., Ltd.",
    address: "baoding city, China",
    country: "China",
    nigeria_verified: false,
  },
): Promise<{ id: string; created: boolean }> {
  const product = {
    name: "PP PE Pelletizing Line",
    category: "Industrial",
    price: 54054054,
    currency: null,
    variants: [],
    image_urls: [],
    ...overrides,
  };
  const rows = await asAdmin<{ id: string; created: boolean }>(
    `select * from public.nextvo_upsert_supplier_product($1, $2, $3::jsonb, $4::jsonb)`,
    ["ebizan", sourceProductId, JSON.stringify(product), supplier === null ? null : JSON.stringify(supplier)],
  );
  return rows[0]!;
}

before(async () => {
  h = await createHarness();
  // `decided_by` and `created_by` are foreign keys to auth.users, so the acting admins
  // must exist as users. Seeding them here keeps the test honest: the decision function
  // records a real user id, not a placeholder.
  await h.raw(`insert into auth.users (id, email) values ($1, 'admin@example.com'), ($2, 'stranger@example.com')`, [
    ADMIN,
    STRANGER,
  ]);
});

after(async () => {
  await h.close();
});

test("anon cannot read supplier products", async () => {
  await assert.rejects(() => asAnon(`select count(*) from public.nextvo_supplier_products`), /permission denied/i);
});

test("a non-admin cannot call the upsert (the definer guard refuses)", async () => {
  await assert.rejects(
    () => asStranger(`select * from public.nextvo_upsert_supplier_product('ebizan', 'x', '{"name":"n"}'::jsonb, null)`),
    /Administrator access required/i,
  );
});

test("the upsert is idempotent: the same listing twice creates then updates one row", async () => {
  const first = await upsertProduct("prod-1");
  assert.equal(first.created, true, "first upsert must report created");

  const second = await upsertProduct("prod-1", { name: "PP PE Pelletizing Line (revised)" });
  assert.equal(second.created, false, "second upsert of the same listing must report updated");
  assert.equal(second.id, first.id, "the row id must be stable across upserts");

  const count = await asAdmin<{ n: number }>(
    `select count(*)::int as n from public.nextvo_supplier_products where source = 'ebizan' and source_product_id = 'prod-1'`,
  );
  assert.equal(count[0]!.n, 1);

  const name = await asAdmin<{ name: string }>(
    `select name from public.nextvo_supplier_products where source_product_id = 'prod-1'`,
  );
  assert.equal(name[0]!.name, "PP PE Pelletizing Line (revised)");
});

test("a price with no stated currency is stored as-is, never coerced to NGN", async () => {
  await upsertProduct("prod-currency", { price: 1234, currency: null });
  const rows = await asAdmin<{ price: string; currency: string | null }>(
    `select price, currency from public.nextvo_supplier_products where source_product_id = 'prod-currency'`,
  );
  assert.equal(Number(rows[0]!.price), 1234);
  assert.equal(rows[0]!.currency, null, "an unstated currency must remain null, not default to NGN");
});

test("the supplier is recorded with the country from the listing (Nigeria not assumed)", async () => {
  await upsertProduct("prod-2");
  const rows = await asAdmin<{ country: string; nigeria_verified: boolean }>(
    `select country, nigeria_verified from public.nextvo_suppliers where source_supplier_id = 's1'`,
  );
  assert.equal(rows[0]!.country, "China");
  assert.equal(rows[0]!.nigeria_verified, false);
});

test("the match trigger populates the search vector from name and category", async () => {
  await upsertProduct("prod-3", { name: "Stainless Steel Water Bottle", category: "Home & Living" });
  const rows = await asAdmin<{ matched: boolean }>(
    `select (match_text @@ to_tsquery('english', 'water <-> bottle')) as matched
     from public.nextvo_supplier_products where source_product_id = 'prod-3'`,
  );
  assert.equal(rows[0]!.matched, true);
});

test("an import candidate is decided exactly once, and approving raises an approval", async () => {
  const product = await upsertProduct("prod-4");
  const candidate = await asAdmin<{ id: string }>(
    `insert into public.nextvo_product_import_candidates (supplier_product_id, proposed)
     values ($1, '{"name":"x"}'::jsonb) returning id`,
    [product.id],
  );
  const candidateId = candidate[0]!.id;

  const approvalsBefore = await asAdmin<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_approvals where action = 'import_supplier_product'`,
  );

  const approved = await asAdmin<{ status: string; approval_id: string | null }>(
    `select * from public.nextvo_decide_import_candidate($1, true, 'looks good')`,
    [candidateId],
  );
  assert.equal(approved[0]!.status, "approved");
  assert.ok(approved[0]!.approval_id, "approving must raise an approval in the existing queue");

  const approvalsAfter = await asAdmin<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_approvals where action = 'import_supplier_product'`,
  );
  assert.equal(approvalsAfter[0]!.n, approvalsBefore[0]!.n + 1);

  // The second decision must be refused: an approval-required action is not reversible by
  // re-deciding it.
  await assert.rejects(
    () => asAdmin(`select * from public.nextvo_decide_import_candidate($1, false, 'changed my mind')`, [candidateId]),
    /already been decided/i,
  );
});

test("a non-admin cannot decide an import candidate", async () => {
  const product = await upsertProduct("prod-5");
  const candidate = await asAdmin<{ id: string }>(
    `insert into public.nextvo_product_import_candidates (supplier_product_id, proposed)
     values ($1, '{}'::jsonb) returning id`,
    [product.id],
  );
  await assert.rejects(
    () => asStranger(`select * from public.nextvo_decide_import_candidate($1, true, '')`, [candidate[0]!.id]),
    /Administrator access required/i,
  );
});

test("a non-admin cannot insert a supplier product directly (no direct grant)", async () => {
  await assert.rejects(
    () =>
      asStranger(
        `insert into public.nextvo_supplier_products (source, source_product_id, name) values ('ebizan', 'hack', 'x')`,
      ),
    /permission denied|row-level security|violates/i,
  );
});

test("the import action is registered as approval-required (manual)", async () => {
  const rows = await asAdmin<{ execution_mode: string }>(
    `select execution_mode from public.nextvo_zenitsu_action_registry where action = 'import_supplier_product'`,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.execution_mode, "manual");
});

test("an admin can append crawl activity, but cannot later edit it", async () => {
  await asAdmin(`insert into public.nextvo_crawler_activity (source, status, message) values ('ebizan', 'ok', 'ran')`);
  await assert.rejects(
    () => asAdmin(`update public.nextvo_crawler_activity set message = 'tampered' where source = 'ebizan'`),
    /permission denied/i,
  );
});
