import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the product editor preserves handoff mode and fails closed on partial related-data loads", () => {
  const editor = read("src/app/(admin)/products/[id]/page.tsx");
  assert.match(editor, /loadedMode: handoffPreorder\.fulfilmentType/);
  assert.match(editor, /Could not load all product data; saving is disabled/);
  assert.match(editor, /!Array\.isArray\(imagesResult\.data\)/);
  assert.match(editor, /!Array\.isArray\(variantsResult\.data\)/);
  assert.match(editor, /setOriginalProductIdentity\(\{ id, slug: product\.slug/);
  assert.match(editor, /preorderNoticePreview\(preorder\)/);
  assert.match(editor, /Customer-facing notice preview/);
  assert.match(editor, /Private · Supplier Product Cost \(NGN\)/);
  assert.match(editor, /Private · Supplier Shipping Cost \(NGN\)/);
  assert.match(editor, /min="1"/);
  assert.match(editor, /rpc\("nextvo_admin_save_product_with_preorder"/);
  assert.match(editor, /p_preorder: preorderConfig/);
});

test("the accepting-only API update does not rewrite fulfilment mode", () => {
  const route = read("src/app/api/preorders/route.ts");
  const toggle = route.slice(route.indexOf('if (input.action === "toggle_accepting")'));
  assert.match(toggle, /p_config: \{\s*preorder_enabled: input\.preorder_enabled,\s*\}/);
  assert.doesNotMatch(toggle.slice(0, toggle.indexOf("// convert_to_stock")), /fulfilment_type/);
  assert.match(route, /isAuthorizedAdmin/);
  assert.match(route, /nextvo_admin_save_product_preorder/);
});

test("the new SQL contract keeps RPC signatures, private storage and non-destructive guards", () => {
  const migration = read("supabase/migrations/20261228120000_nextvo_preorder_storefront_contract.sql");
  const transaction = read("supabase/migrations/20261227215457_nextvo_product_save_transaction_repair.sql");
  assert.match(
    migration,
    /create or replace function public\.nextvo_admin_save_product_preorder\(\s*p_product_id uuid,\s*p_config jsonb\s*\)/i,
  );
  assert.match(
    transaction,
    /create or replace function public\.nextvo_admin_save_product_with_preorder\(\s*p_product jsonb,\s*p_private jsonb,\s*p_images jsonb default '\[\]'::jsonb,\s*p_variants jsonb default '\[\]'::jsonb,\s*p_preorder jsonb default '\{\}'::jsonb\s*\)/i,
  );
  assert.match(migration, /insert into public\.nextvo_admin_product_details/);
  assert.match(migration, /preorder_supplier_cost_ngn/);
  assert.match(migration, /preorder_supplier_shipping_cost_ngn/);
  assert.match(migration, /nextvo_preorder_accepting_guard_trg/);
  assert.match(migration, /preorder_delivery_min_days >= 1/);
  assert.match(migration, /not valid/i);
  assert.match(migration, /v_mode is null or v_mode not in/);
  assert.match(migration, /jsonb_typeof\(p_config -> 'preorder_enabled'\) = 'boolean'/);
  assert.match(migration, /v_cost <> trunc\(v_cost, 2\)/);
  assert.match(migration, /v_min_raw::numeric/);
  assert.match(migration, /v_max_raw::numeric/);
  assert.match(migration, /v_cost_raw::numeric/);
  assert.match(migration, /finite NGN amount/);
  assert.match(migration, /Do not even cast dormant/);
  assert.match(migration, /nextvo_admin_save_product_with_preorder\(jsonb,jsonb,jsonb,jsonb,jsonb\)/);
  assert.doesNotMatch(migration, /drop\s+column/i);
  assert.doesNotMatch(migration, /grant\s+[^;]*\banon\b/i);
});
