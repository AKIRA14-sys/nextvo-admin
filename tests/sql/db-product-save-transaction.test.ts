import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * The product editor's combined save contract, exercised against real Postgres.
 *
 * The storefront migration 002 declares products.slug UNIQUE; the local stub now
 * declares the same constraint. No live database is contacted and no migration is
 * claimed to have run in Supabase.
 */

let h: Harness;
const ADMIN = "a0000000-0000-4000-8000-000000000001";
const CUSTOMER = "a0000000-0000-4000-8000-000000000002";
const CATEGORY = "a1000000-0000-4000-8000-000000000001";

const asAdmin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asCustomer = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", CUSTOMER, sql, params, {});

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'save-admin@nextvo.test'), ($2,'save-customer@nextvo.test')`,
    [ADMIN, CUSTOMER],
  );
  await h.raw(
    `insert into public.categories (id, slug, name, active) values ($1,'save-category','Save Category',true)`,
    [CATEGORY],
  );
});

after(async () => {
  await h?.close();
});

type ProductInput = {
  id: string;
  slug: string;
  name?: string;
  price?: number;
  stock?: number;
};
type SaveInput = {
  product: ProductInput;
  createIfMissing?: boolean;
  status?: "draft" | "published" | "unpublished" | "unavailable";
  preorder?: Record<string, unknown>;
  images?: Array<Record<string, unknown>>;
  variants?: Array<Record<string, unknown>>;
  supplierName?: string;
};

function preorderConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fulfilment_type: "pre_order",
    preorder_enabled: true,
    preorder_delivery_min_days: 10,
    preorder_delivery_max_days: 20,
    preorder_message: "Ships from overseas.",
    preorder_supplier_cost_ngn: 8500,
    preorder_supplier_shipping_cost_ngn: 3238,
    ...overrides,
  };
}

function inStockConfig(): Record<string, unknown> {
  // The editor deliberately omits dormant values so the RPC preserves them.
  return {
    fulfilment_type: "in_stock",
    preorder_enabled: false,
  };
}

async function save(input: SaveInput): Promise<string> {
  const product = {
    id: input.product.id,
    slug: input.product.slug,
    name: input.product.name ?? `Product ${input.product.slug}`,
    description: "A real test description",
    brand: "Test brand",
    price_ngn: input.product.price ?? 21999,
    compare_at_price_ngn: null,
    currency_code: "NGN",
    category_id: CATEGORY,
    subcategory_id: null,
    image_url: null,
    stock_quantity: input.product.stock ?? 3,
    featured: false,
    is_new_arrival: false,
    attributes: { key_features: ["Test"] },
    search_terms: [input.product.slug],
  };
  const privateData = {
    status: input.status ?? "draft",
    short_description: "Private summary",
    supplier_name: input.supplierName ?? "Supplier",
    supplier_product_url: "",
    supplier_price: null,
    supplier_currency: "NGN",
    local_sourcing_cost_ngn: null,
    source_data: {},
    source_image_urls: [],
    ...(input.createIfMissing ? { create_if_missing: true } : {}),
  };
  const rows = await asAdmin<{ saved_id: string }>(
    `select public.nextvo_admin_save_product_with_preorder(
       $1::jsonb, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb
     ) as saved_id`,
    [
      JSON.stringify(product),
      JSON.stringify(privateData),
      JSON.stringify(input.images ?? []),
      JSON.stringify(input.variants ?? []),
      JSON.stringify(input.preorder ?? {}),
    ],
  );
  assert.ok(rows[0]?.saved_id, "the combined RPC returned the saved product ID");
  return rows[0].saved_id;
}

async function productRows(slug: string) {
  return h.raw<Record<string, unknown>>(`select * from public.products where slug = $1`, [slug]);
}

async function imageRows(productId: string) {
  return h.raw<{ image_url: string; sort_order: number }>(
    `select image_url, sort_order from public.product_images where product_id = $1 order by sort_order`,
    [productId],
  );
}

test("creates an in-stock product with one stable ID and no stale pre-order state", async () => {
  const id = "a2000000-0000-4000-8000-000000000001";
  const saved = await save({
    product: { id, slug: "save-in-stock", price: 12000, stock: 4 },
    createIfMissing: true,
    preorder: inStockConfig(),
  });
  assert.equal(saved, id);
  const rows = await productRows("save-in-stock");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, id);
  assert.equal(rows[0]?.fulfilment_type, "in_stock");
  assert.equal(rows[0]?.preorder_enabled, false);
  assert.equal(rows[0]?.active, false);
});

test("creates a pre-order product and saves its verified configuration and costs", async () => {
  const id = "a2000000-0000-4000-8000-000000000002";
  const saved = await save({
    product: { id, slug: "save-preorder", price: 21999 },
    createIfMissing: true,
    preorder: preorderConfig(),
  });
  assert.equal(saved, id);
  const [row] = await h.raw<Record<string, unknown>>(`select * from public.products where id = $1`, [id]);
  assert.equal(row?.fulfilment_type, "pre_order");
  assert.equal(row?.preorder_enabled, true);
  assert.equal(row?.preorder_delivery_min_days, 10);
  assert.equal(row?.preorder_delivery_max_days, 20);
  assert.equal(row?.preorder_message, "Ships from overseas.");
  const [details] = await h.raw<{ preorder_total_supplier_cost_ngn: number }>(
    `select preorder_total_supplier_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(Number(details?.preorder_total_supplier_cost_ngn), 11738);
  const audit = await h.raw<{ source: string }>(
    `select source from public.nextvo_product_audit where product_id = $1`,
    [id],
  );
  assert.ok(audit.some((entry) => entry.source === "preorder_config"));
});

test("pre-order retries preserve omitted fields and distinguish null from zero costs", async () => {
  const id = "a2000000-0000-4000-8000-000000000020";
  await save({
    product: { id, slug: "save-cost-semantics", price: 21999 },
    createIfMissing: true,
    preorder: preorderConfig({ preorder_supplier_cost_ngn: null, preorder_supplier_shipping_cost_ngn: 0 }),
  });
  const [initialDetails] = await h.raw<{
    preorder_supplier_cost_ngn: number | null;
    preorder_supplier_shipping_cost_ngn: number | null;
  }>(
    `select preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(initialDetails?.preorder_supplier_cost_ngn, null);
  assert.notEqual(initialDetails?.preorder_supplier_shipping_cost_ngn, null);
  assert.equal(Number(initialDetails?.preorder_supplier_shipping_cost_ngn), 0);

  await save({
    product: { id, slug: "save-cost-semantics", price: 21999 },
    preorder: {
      fulfilment_type: "pre_order",
      preorder_supplier_cost_ngn: 0,
      preorder_supplier_shipping_cost_ngn: null,
    },
  });
  let [details] = await h.raw<{
    preorder_supplier_cost_ngn: number | null;
    preorder_supplier_shipping_cost_ngn: number | null;
  }>(
    `select preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.notEqual(details?.preorder_supplier_cost_ngn, null);
  assert.equal(Number(details?.preorder_supplier_cost_ngn), 0);
  assert.equal(details?.preorder_supplier_shipping_cost_ngn, null);

  // Neither the delivery window, notice, accepting switch nor the zero cost is
  // mentioned in this retry; all must survive unchanged.
  await save({
    product: { id, slug: "save-cost-semantics", price: 21999 },
    preorder: { fulfilment_type: "pre_order" },
  });
  [details] = await h.raw<{
    preorder_supplier_cost_ngn: number | null;
    preorder_supplier_shipping_cost_ngn: number | null;
  }>(
    `select preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.notEqual(details?.preorder_supplier_cost_ngn, null);
  assert.equal(Number(details?.preorder_supplier_cost_ngn), 0);
  assert.equal(details?.preorder_supplier_shipping_cost_ngn, null);
  const [product] = await h.raw<Record<string, unknown>>(`select * from public.products where id = $1`, [id]);
  assert.equal(product?.preorder_enabled, true);
  assert.equal(product?.preorder_delivery_min_days, 10);
  assert.equal(product?.preorder_delivery_max_days, 20);
  assert.equal(product?.preorder_message, "Ships from overseas.");
});

test("edits preserve the product ID and existing image references", async () => {
  const id = "a2000000-0000-4000-8000-000000000003";
  const image = { image_url: "https://images.example.test/original.jpg", alt_text: "Original", sort_order: 0 };
  await save({
    product: { id, slug: "save-edit", name: "Before", price: 10000 },
    createIfMissing: true,
    preorder: inStockConfig(),
    images: [image],
  });
  const saved = await save({
    product: { id, slug: "save-edit", name: "After", price: 11000 },
    preorder: inStockConfig(),
    images: [image],
    supplierName: "Updated supplier",
  });
  assert.equal(saved, id);
  assert.equal((await productRows("save-edit")).length, 1);
  assert.equal((await productRows("save-edit"))[0]?.name, "After");
  assert.deepEqual(await imageRows(id), [{ image_url: image.image_url, sort_order: 0 }]);
  const [details] = await h.raw<{ supplier_name: string }>(
    `select supplier_name from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(details?.supplier_name, "Updated supplier");
});

test("switching to in-stock preserves dormant configuration and private costs without changing the ID", async () => {
  const id = "a2000000-0000-4000-8000-000000000004";
  await save({
    product: { id, slug: "save-convert", price: 21999 },
    createIfMissing: true,
    preorder: preorderConfig(),
  });
  const saved = await save({
    product: { id, slug: "save-convert", price: 22000 },
    // A legacy full payload must not clear or replace the saved dormant values.
    preorder: {
      fulfilment_type: "in_stock",
      preorder_enabled: true,
      preorder_delivery_min_days: 0,
      preorder_delivery_max_days: 0,
      preorder_message: "stale replacement",
      preorder_supplier_cost_ngn: null,
      preorder_supplier_shipping_cost_ngn: null,
    },
  });
  assert.equal(saved, id);
  const [row] = await h.raw<Record<string, unknown>>(`select * from public.products where id = $1`, [id]);
  assert.equal(row?.fulfilment_type, "in_stock");
  assert.equal(row?.preorder_enabled, false);
  assert.equal(row?.preorder_delivery_min_days, 10);
  assert.equal(row?.preorder_delivery_max_days, 20);
  assert.equal(row?.preorder_message, "Ships from overseas.");
  const [details] = await h.raw<{
    preorder_supplier_cost_ngn: number | null;
    preorder_supplier_shipping_cost_ngn: number | null;
  }>(
    `select preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(Number(details?.preorder_supplier_cost_ngn), 8500);
  assert.equal(Number(details?.preorder_supplier_shipping_cost_ngn), 3238);
});

test("in-stock preservation ignores malformed dormant input instead of casting it", async () => {
  const id = "a2000000-0000-4000-8000-000000000024";
  await save({
    product: { id, slug: "save-dormant-malformed", price: 21999 },
    createIfMissing: true,
    preorder: preorderConfig(),
  });
  await save({
    product: { id, slug: "save-dormant-malformed", price: 22000 },
    preorder: {
      fulfilment_type: "in_stock",
      preorder_enabled: "not-a-boolean",
      preorder_delivery_min_days: "not-a-number",
      preorder_delivery_max_days: { stale: true },
      preorder_message: { stale: true },
      preorder_supplier_cost_ngn: "not-a-number",
      preorder_supplier_shipping_cost_ngn: ["stale"],
    },
  });
  const [row] = await h.raw<Record<string, unknown>>(`select * from public.products where id = $1`, [id]);
  assert.equal(row?.fulfilment_type, "in_stock");
  assert.equal(row?.preorder_enabled, false);
  assert.equal(row?.preorder_delivery_min_days, 10);
  assert.equal(row?.preorder_delivery_max_days, 20);
  assert.equal(row?.preorder_message, "Ships from overseas.");
  const [details] = await h.raw<{ preorder_total_supplier_cost_ngn: number }>(
    `select preorder_total_supplier_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(Number(details?.preorder_total_supplier_cost_ngn), 11738);
});

test("a failed secondary write rolls back creation and the same ID can be retried", async () => {
  const id = "a2000000-0000-4000-8000-000000000005";
  const input: SaveInput = {
    product: { id, slug: "save-rollback", price: 21999 },
    createIfMissing: true,
    preorder: preorderConfig({ preorder_delivery_min_days: 30, preorder_delivery_max_days: 20 }),
  };
  await assert.rejects(() => save(input), /maximum delivery days/);
  assert.equal((await productRows("save-rollback")).length, 0, "the product insert was rolled back");
  const saved = await save({ ...input, preorder: preorderConfig() });
  assert.equal(saved, id);
  assert.equal((await productRows("save-rollback")).length, 1, "retry created exactly one product");
});

test("a committed retry updates the same client ID instead of inserting a duplicate", async () => {
  const id = "a2000000-0000-4000-8000-000000000006";
  const input: SaveInput = {
    product: { id, slug: "save-committed-retry", name: "First response", price: 10000 },
    createIfMissing: true,
    preorder: inStockConfig(),
  };
  assert.equal(await save(input), id);
  const retried = await save({
    ...input,
    product: { ...input.product, name: "Retry completed", price: 11000 },
  });
  assert.equal(retried, id);
  const rows = await productRows("save-committed-retry");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.name, "Retry completed");
  assert.equal(Number(rows[0]?.price_ngn), 11000);
});

test("a failed edit rolls back product, image and pre-order changes together", async () => {
  const id = "a2000000-0000-4000-8000-000000000007";
  const image = { image_url: "https://images.example.test/gallery.jpg", alt_text: "Gallery", sort_order: 0 };
  await save({
    product: { id, slug: "save-edit-rollback", name: "Original", price: 10000 },
    createIfMissing: true,
    preorder: preorderConfig(),
    images: [image],
  });
  await assert.rejects(
    () =>
      save({
        product: { id, slug: "save-edit-rollback", name: "Should not persist", price: 99999 },
        preorder: preorderConfig({ preorder_supplier_cost_ngn: -1 }),
        images: [{ ...image, image_url: "https://images.example.test/replacement.jpg" }],
      }),
    /cannot be negative/,
  );
  const [row] = await h.raw<Record<string, unknown>>(`select * from public.products where id = $1`, [id]);
  assert.equal(row?.name, "Original");
  assert.equal(Number(row?.price_ngn), 10000);
  assert.deepEqual(await imageRows(id), [{ image_url: image.image_url, sort_order: 0 }]);
  const [details] = await h.raw<{ preorder_supplier_cost_ngn: number }>(
    `select preorder_supplier_cost_ngn from public.nextvo_admin_product_details where product_id = $1`,
    [id],
  );
  assert.equal(Number(details?.preorder_supplier_cost_ngn), 8500);
});

test("duplicate slug fails without creating or modifying another product", async () => {
  const existing = "a2000000-0000-4000-8000-000000000008";
  const attempted = "a2000000-0000-4000-8000-000000000009";
  await save({
    product: { id: existing, slug: "save-duplicate", name: "Existing product", price: 5000 },
    createIfMissing: true,
    preorder: inStockConfig(),
  });
  await assert.rejects(
    () =>
      save({
        product: { id: attempted, slug: "save-duplicate", name: "Duplicate product", price: 6000 },
        createIfMissing: true,
        preorder: inStockConfig(),
      }),
    /duplicate key|unique/i,
  );
  const rows = await productRows("save-duplicate");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, existing);
  assert.equal(rows[0]?.name, "Existing product");
  assert.equal((await h.raw(`select id from public.products where id = $1`, [attempted])).length, 0);
});

test("publishing retains the storefront visibility and image contract without a second event", async () => {
  const id = "a2000000-0000-4000-8000-000000000010";
  const image = { image_url: "https://images.example.test/published.jpg", alt_text: "Published", sort_order: 0 };
  await save({
    product: { id, slug: "save-published", price: 21999 },
    createIfMissing: true,
    status: "published",
    preorder: preorderConfig(),
    images: [image],
  });
  const [row] = await h.raw<Record<string, unknown>>(`select * from public.products where id = $1`, [id]);
  assert.equal(row?.active, true);
  assert.equal(row?.slug, "save-published");
  assert.equal(row?.fulfilment_type, "pre_order");
  assert.deepEqual(await imageRows(id), [{ image_url: image.image_url, sort_order: 0 }]);
  const countEvents = async () =>
    h.raw<{ n: number }>(`select count(*)::int as n from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  assert.equal(Number((await countEvents())[0]?.n), 1);
  await save({
    product: { id, slug: "save-published", price: 22000 },
    status: "published",
    preorder: preorderConfig({ preorder_enabled: false }),
    images: [image],
  });
  assert.equal(
    Number((await countEvents())[0]?.n),
    1,
    "an edit of an already published product is not a new publication",
  );
});

test("the combined RPC is admin-only and rejected callers create nothing", async () => {
  const id = "a2000000-0000-4000-8000-000000000011";
  const product = JSON.stringify({
    id,
    slug: "save-denied",
    name: "Denied",
    price_ngn: 1000,
    stock_quantity: 1,
    category_id: CATEGORY,
  });
  const privateData = JSON.stringify({ status: "draft", create_if_missing: true });
  await assert.rejects(
    () =>
      asCustomer(
        `select public.nextvo_admin_save_product_with_preorder($1::jsonb,$2::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb)`,
        [product, privateData],
      ),
    /Administrator access required|permission denied/i,
  );
  assert.equal((await h.raw(`select id from public.products where id = $1`, [id])).length, 0);
});

test("new and edited products record real audit before/after prices", async () => {
  const id = "a2000000-0000-4000-8000-000000000012";
  await save({
    product: { id, slug: "save-audit", price: 10000 },
    createIfMissing: true,
    preorder: inStockConfig(),
  });
  const [initial] = await h.raw<Record<string, unknown>>(
    `select price_before, price_after from public.nextvo_product_audit where product_id = $1 and source = 'editor' order by id limit 1`,
    [id],
  );
  assert.equal(initial?.price_before, null, "a new product has no synthetic placeholder price");
  assert.equal(Number(initial?.price_after), 10000);
  await save({
    product: { id, slug: "save-audit", price: 12000 },
    preorder: inStockConfig(),
  });
  const audits = await h.raw<Record<string, unknown>>(
    `select price_before, price_after from public.nextvo_product_audit where product_id = $1 and source = 'editor' order by id`,
    [id],
  );
  assert.equal(audits.length, 2);
  assert.equal(Number(audits[1]?.price_before), 10000);
  assert.equal(Number(audits[1]?.price_after), 12000);
});

test("same-ID edits preserve variant identity while updating the variant", async () => {
  const id = "a2000000-0000-4000-8000-000000000013";
  await save({
    product: { id, slug: "save-variant", price: 10000 },
    createIfMissing: true,
    preorder: inStockConfig(),
    variants: [{ label: "Red", sku: "OLD-SKU", price_ngn: 10000, stock_quantity: 2, options: { color: "Red" } }],
  });
  const [before] = await h.raw<{ id: string }>(`select id from public.product_variants where product_id = $1`, [id]);
  assert.ok(before?.id);
  await save({
    product: { id, slug: "save-variant", price: 11000 },
    preorder: inStockConfig(),
    variants: [
      {
        id: before.id,
        label: "Blue",
        sku: "NEW-SKU",
        price_ngn: 11000,
        stock_quantity: 4,
        options: { color: "Blue" },
      },
    ],
  });
  const variants = await h.raw<Record<string, unknown>>(
    `select id, label, sku, stock_quantity, active from public.product_variants where product_id = $1`,
    [id],
  );
  assert.equal(variants.length, 1);
  assert.equal(variants[0]?.id, before.id);
  assert.equal(variants[0]?.label, "Blue");
  assert.equal(variants[0]?.sku, "NEW-SKU");
  assert.equal(Number(variants[0]?.stock_quantity), 4);
  assert.equal(variants[0]?.active, true);
});

test("a published slug change is rejected without changing the product or its URL", async () => {
  const id = "a2000000-0000-4000-8000-000000000014";
  await save({
    product: { id, slug: "save-slug-locked", price: 10000 },
    createIfMissing: true,
    status: "published",
    preorder: inStockConfig(),
  });
  await assert.rejects(
    () =>
      save({
        product: { id, slug: "save-slug-changed", price: 99999 },
        status: "published",
        preorder: inStockConfig(),
      }),
    /Published product slug cannot be changed/,
  );
  const [row] = await h.raw<Record<string, unknown>>(`select slug, price_ngn from public.products where id = $1`, [id]);
  assert.equal(row?.slug, "save-slug-locked");
  assert.equal(Number(row?.price_ngn), 10000);
  assert.equal((await productRows("save-slug-changed")).length, 0);
});

test("draft creation is quiet, a real publish emits once, and rollback emits nothing", async () => {
  const draftId = "a2000000-0000-4000-8000-000000000015";
  await save({
    product: { id: draftId, slug: "save-draft-event", price: 10000 },
    createIfMissing: true,
    status: "draft",
    preorder: inStockConfig(),
  });
  const eventCount = async (id: string) =>
    h.raw<{ n: number }>(`select count(*)::int as n from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  assert.equal(Number((await eventCount(draftId))[0]?.n), 0);
  await save({
    product: { id: draftId, slug: "save-draft-event", price: 10000 },
    status: "published",
    preorder: inStockConfig(),
  });
  assert.equal(Number((await eventCount(draftId))[0]?.n), 1);

  const rolledBackId = "a2000000-0000-4000-8000-000000000016";
  await assert.rejects(() =>
    save({
      product: { id: rolledBackId, slug: "save-rolled-back-event", price: 10000 },
      createIfMissing: true,
      status: "published",
      preorder: preorderConfig({ preorder_delivery_min_days: 30, preorder_delivery_max_days: 20 }),
    }),
  );
  assert.equal((await productRows("save-rolled-back-event")).length, 0);
  assert.equal(Number((await eventCount(rolledBackId))[0]?.n), 0);
});

test("invalid new and draft slugs fail clearly without creating or renaming a product", async () => {
  const id = "a2000000-0000-4000-8000-000000000018";
  await assert.rejects(
    () =>
      save({
        product: { id, slug: "Bad_Slug", price: 10000 },
        createIfMissing: true,
        preorder: inStockConfig(),
      }),
    /slug must be 120 characters/,
  );
  assert.equal((await h.raw(`select id from public.products where id = $1`, [id])).length, 0);
  await save({
    product: { id, slug: "save-valid-draft", price: 10000 },
    createIfMissing: true,
    preorder: inStockConfig(),
  });
  await assert.rejects(
    () =>
      save({
        product: { id, slug: "bad_slug", price: 10000 },
        preorder: inStockConfig(),
      }),
    /slug must be 120 characters/,
  );
  const [row] = await h.raw<{ slug: string }>(`select slug from public.products where id = $1`, [id]);
  assert.equal(row?.slug, "save-valid-draft");
});

test("a legacy published slug is preserved verbatim instead of being normalized", async () => {
  const id = "a2000000-0000-4000-8000-000000000019";
  await save({
    product: { id, slug: "save-legacy-published", price: 10000 },
    createIfMissing: true,
    status: "published",
    preorder: inStockConfig(),
  });
  await h.raw(`update public.products set slug = 'Legacy_Slug' where id = $1`, [id]);
  const saved = await save({
    product: { id, slug: "Legacy_Slug", price: 10000 },
    status: "published",
    preorder: inStockConfig(),
  });
  assert.equal(saved, id);
  const [row] = await h.raw<{ slug: string }>(`select slug from public.products where id = $1`, [id]);
  assert.equal(row?.slug, "Legacy_Slug");
});

test("the legacy RPC still requires an existing ID unless create_if_missing is explicit", async () => {
  const id = "a2000000-0000-4000-8000-000000000017";
  const product = JSON.stringify({
    id,
    slug: "save-legacy-id",
    name: "Legacy ID",
    price_ngn: 10000,
    stock_quantity: 1,
    category_id: CATEGORY,
  });
  await assert.rejects(
    () =>
      asAdmin(`select public.nextvo_admin_save_product($1::jsonb, $2::jsonb, '[]'::jsonb, '[]'::jsonb)`, [
        product,
        JSON.stringify({ status: "draft" }),
      ]),
    /Product not found/,
  );
  assert.equal((await h.raw(`select id from public.products where id = $1`, [id])).length, 0);
  const saved = await save({
    product: { id, slug: "save-legacy-id", price: 10000 },
    createIfMissing: true,
    preorder: inStockConfig(),
  });
  assert.equal(saved, id);
});

test("a missing audit relation rolls back the whole RPC without a false success", async () => {
  const isolated = await createHarness();
  try {
    await isolated.raw(`insert into auth.users (id, email) values ($1,'missing-audit-admin@nextvo.test')`, [ADMIN]);
    await isolated.raw(
      `insert into public.categories (id, slug, name, active) values ($1,'missing-audit-category','Missing Audit',true)`,
      [CATEGORY],
    );
    await isolated.raw(`drop table public.nextvo_product_audit`);
    const id = "a2000000-0000-4000-8000-000000000021";
    const product = JSON.stringify({
      id,
      slug: "save-missing-audit",
      name: "Missing audit rollback",
      price_ngn: 10000,
      stock_quantity: 1,
      category_id: CATEGORY,
    });
    const privateData = JSON.stringify({ status: "draft", create_if_missing: true });
    await assert.rejects(
      () =>
        isolated.as(
          "authenticated",
          ADMIN,
          `select public.nextvo_admin_save_product_with_preorder(
             $1::jsonb, $2::jsonb, '[]'::jsonb, '[]'::jsonb, $3::jsonb
           )`,
          [product, privateData, JSON.stringify(inStockConfig())],
          ADMIN_CLAIMS,
        ),
      /nextvo_product_audit|does not exist/i,
    );
    assert.equal((await isolated.raw(`select id from public.products where id = $1`, [id])).length, 0);
  } finally {
    await isolated.close();
  }
});

test("reapplying the migration preserves three distinct gaming-headset catalogue fixtures", async () => {
  const isolated = await createHarness();
  try {
    await isolated.raw(
      `insert into public.categories (id, slug, name, active) values ($1, 'gaming-test-category', 'Gaming Test', true)`,
      [CATEGORY],
    );
    await isolated.raw(
      `with fixtures(id, slug, price, stock, gallery_count) as (
         values
           ('b1000000-0000-4000-8000-000000000001'::uuid, 'gaming-headset-alpha', 10000::numeric, 1, 1),
           ('b1000000-0000-4000-8000-000000000002'::uuid, 'gaming-headset-beta', 12000::numeric, 2, 2),
           ('b1000000-0000-4000-8000-000000000003'::uuid, 'gaming-headset-gamma', 15000::numeric, 3, 3)
       )
       insert into public.products (id, category_id, slug, name, price_ngn, stock_quantity, active)
       select id, $1::uuid, slug, 'Gaming Headset', price, stock, false from fixtures`,
      [CATEGORY],
    );
    await isolated.raw(
      `with fixtures(id, slug, gallery_count) as (
         values
           ('b1000000-0000-4000-8000-000000000001'::uuid, 'gaming-headset-alpha', 1),
           ('b1000000-0000-4000-8000-000000000002'::uuid, 'gaming-headset-beta', 2),
           ('b1000000-0000-4000-8000-000000000003'::uuid, 'gaming-headset-gamma', 3)
       )
       insert into public.product_images (product_id, image_url, sort_order)
       select f.id, 'https://images.example.test/' || f.slug || '-' || g, g
       from fixtures f cross join lateral generate_series(1, f.gallery_count) as g`,
    );
    const productQuery = `select id, slug, price_ngn, stock_quantity from public.products where slug like 'gaming-headset-%' order by slug`;
    const imageQuery = `select product_id, count(*)::int as gallery_count from public.product_images where product_id in (select id from public.products where slug like 'gaming-headset-%') group by product_id order by product_id`;
    const productsBefore = await isolated.raw(productQuery);
    const imagesBefore = await isolated.raw(imageQuery);
    assert.equal(productsBefore.length, 3);
    assert.deepEqual(
      imagesBefore.map((row) => Number(row.gallery_count)),
      [1, 2, 3],
    );

    const migration = readFileSync(
      new URL("../../supabase/migrations/20261227215457_nextvo_product_save_transaction_repair.sql", import.meta.url),
      "utf8",
    );
    await isolated.db.exec(migration);
    assert.deepEqual(await isolated.raw(productQuery), productsBefore);
    assert.deepEqual(await isolated.raw(imageQuery), imagesBefore);
  } finally {
    await isolated.close();
  }
});

test("the timestamped migration restores the verified audit table and rejects an unexpected shape", async () => {
  const isolated = await createHarness();
  try {
    await isolated.raw(`drop table public.nextvo_product_audit`);
    const migration = readFileSync(
      new URL("../../supabase/migrations/20261227215457_nextvo_product_save_transaction_repair.sql", import.meta.url),
      "utf8",
    );
    await isolated.db.exec(migration);
    const columns = await isolated.raw<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'nextvo_product_audit' order by ordinal_position`,
    );
    assert.deepEqual(
      columns.map((column) => column.column_name),
      [
        "id",
        "product_id",
        "changed_by",
        "price_before",
        "price_after",
        "compare_before",
        "compare_after",
        "status_before",
        "status_after",
        "source",
        "changed_at",
      ],
    );
    await isolated.raw(`alter table public.nextvo_product_audit add column unexpected text`);
    await assert.rejects(() => isolated.db.exec(migration), /does not match the verified Admin audit columns/);
  } finally {
    await isolated.close();
  }
});
