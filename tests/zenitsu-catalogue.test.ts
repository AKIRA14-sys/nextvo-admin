/**
 * Part 3 — catalogue retrieval: exact totals from count queries (never a page's
 * length), pagination with an honest `more` flag, active/inactive filters, omission
 * of missing fields instead of invention, honest DB failures, empty-but-genuinely-zero
 * results, and hard separation of NEXTVO products from supplier/import data.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CHAT_TOOLS, CALL_TOOLS } from "../src/lib/server/zenitsu/conversation";
import { runTool, type ToolContext } from "../src/lib/server/zenitsu/tools";

const toolsSrc = readFileSync("src/lib/server/zenitsu/tools.ts", "utf8");

type MockConfig = {
  total?: number;
  active?: number;
  inactive?: number;
  pageRows?: Array<Record<string, unknown>>;
  pageCount?: number;
  categories?: Array<{ id: string; name: string }>;
  subcategories?: Array<{ id: string; name: string }>;
  failOn?: string;
};

type QueryRecord = { table: string; ops: string[] };

/** Minimal postgrest-shaped thenable client: records ops, routes by table/ops. */
function mockClient(config: MockConfig): { client: SupabaseClient; log: QueryRecord[] } {
  const log: QueryRecord[] = [];
  const build = (rec: QueryRecord): { data: unknown; error: { message: string } | null; count: number | null } => {
    if (config.failOn === rec.table) {
      return { data: null, error: { message: `${rec.table} relation is not allowed` }, count: null };
    }
    if (rec.table === "products") {
      if (rec.ops.some((op) => op.startsWith("count:") && op.includes("head"))) {
        if (rec.ops.includes("eq:active=true")) return { data: null, error: null, count: config.active ?? 0 };
        if (rec.ops.includes("eq:active=false")) return { data: null, error: null, count: config.inactive ?? 0 };
        return { data: null, error: null, count: config.total ?? 0 };
      }
      if (rec.ops.some((op) => op.startsWith("range:"))) {
        return { data: config.pageRows ?? [], error: null, count: config.pageCount ?? (config.pageRows ?? []).length };
      }
      return { data: [], error: null, count: 0 };
    }
    if (rec.table === "categories") return { data: config.categories ?? [], error: null, count: null };
    if (rec.table === "subcategories") return { data: config.subcategories ?? [], error: null, count: null };
    return { data: [], error: null, count: null };
  };

  const client = {
    from(table: string) {
      const rec: QueryRecord = { table, ops: [] };
      log.push(rec);
      const qb: Record<string, unknown> = {};
      const chain = (op?: string) => () => {
        if (op) rec.ops.push(op);
        return qb;
      };
      qb.select = (cols: string, opts?: { count?: string; head?: boolean }) => {
        rec.ops.push(`select:${cols}`);
        if (opts?.count) rec.ops.push(`count:${opts.count}${opts.head ? ":head" : ""}`);
        return qb;
      };
      qb.eq = (col: string, value: unknown) => chain(`eq:${col}=${String(value)}`)();
      qb.ilike = (col: string, value: unknown) => chain(`ilike:${col}=${String(value)}`)();
      qb.in = (col: string) => chain(`in:${col}`)();
      qb.order = (col: string) => chain(`order:${col}`)();
      qb.range = (a: number, b: number) => chain(`range:${a}-${b}`)();
      qb.then = (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) => Promise.resolve(build(rec)).then(resolve, reject);
      return qb;
    },
  };
  return { client: client as unknown as SupabaseClient, log };
}

function ctx(client: SupabaseClient): ToolContext {
  return { supabase: client, allowed: CHAT_TOOLS, now: () => new Date("2026-06-15T10:00:00Z") };
}

describe("list_catalog_products — exact totals and honest pagination", () => {
  it("uses count queries for totals, never the page length", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      name: `Product ${i + 1}`,
      category_id: null,
      subcategory_id: null,
      description: null,
      price_ngn: 1000 + i,
      stock_quantity: i,
      active: true,
      created_at: "2026-06-01T00:00:00Z",
      image_url: null,
    }));
    const { client } = mockClient({ total: 30, active: 26, inactive: 4, pageRows: rows, pageCount: 30 });
    const result = await runTool({ name: "list_catalog_products", args: {} }, ctx(client));
    assert.equal(result.data_available, true);
    const data = (result as { data: Record<string, unknown> }).data;
    const pagination = data.pagination as Record<string, unknown>;
    assert.equal(pagination.total_records, 30, "total comes from count:exact, not rows.length");
    assert.equal(pagination.catalog_total_active, 26);
    assert.equal(pagination.catalog_total_inactive, 4);
    assert.equal(pagination.returned, 12);
    assert.equal(pagination.total_pages, 3);
    assert.equal(pagination.more, true, "page 1 of 3 offers a next page");
    assert.equal(pagination.page, 1);
  });

  it("flips `more` off on the last page and stays honest past the end", async () => {
    const { client } = mockClient({ total: 30, active: 30, inactive: 0, pageRows: [], pageCount: 30 });
    const last = await runTool({ name: "list_catalog_products", args: { page: 3, page_size: 12 } }, ctx(client));
    const lastPagination = (last as { data: { pagination: Record<string, unknown> } }).data.pagination;
    assert.equal(lastPagination.total_pages, 3);
    assert.equal(lastPagination.more, false, "page 3 of 3 is the end");

    const past = await runTool({ name: "list_catalog_products", args: { page: 9, page_size: 12 } }, ctx(client));
    const pastPagination = (past as { data: { pagination: Record<string, unknown> } }).data.pagination;
    assert.equal(pastPagination.more, false, "a page beyond the end never claims more data");
    assert.equal(pastPagination.returned, 0);
  });

  it("applies the active/inactive filter and says the counts are filtered", async () => {
    const { client, log } = mockClient({ total: 30, active: 26, inactive: 4, pageRows: [], pageCount: 26 });
    const result = await runTool({ name: "list_catalog_products", args: { status: "active" } }, ctx(client));
    assert.ok(log.some((rec) => rec.table === "products" && rec.ops.includes("eq:active=true")), "the filter reaches SQL");
    const data = (result as { data: Record<string, unknown> }).data;
    assert.ok(String(data.note).includes("status=active"), "the note explains what the totals cover");
    assert.equal((data.pagination as Record<string, unknown>).total_records, 26);
  });

  it("never invents fields a row does not have", async () => {
    const { client } = mockClient({
      total: 1,
      active: 1,
      inactive: 0,
      pageCount: 1,
      pageRows: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          name: "Bare product",
          category_id: null,
          subcategory_id: null,
          description: null,
          price_ngn: 500,
          stock_quantity: 7,
          active: true,
          created_at: "2026-06-01T00:00:00Z",
          image_url: null,
        },
      ],
    });
    const result = await runTool({ name: "list_catalog_products", args: {} }, ctx(client));
    const product = ((result as { data: { products: Array<Record<string, unknown>> } }).data.products)[0];
    assert.equal(product.name, "Bare product");
    assert.equal(product.selling_price_ngn, 500);
    assert.equal(product.stock_quantity, 7);
    assert.ok(!("description" in product), "a null description is omitted, not filled in");
    assert.ok(!("image_url" in product), "a null image is omitted");
    assert.ok(!("category" in product), "no category name is invented when none was resolved");
  });

  it("reports a failed count query as a failure — never as success or zero", async () => {
    const { client } = mockClient({ failOn: "products" });
    const result = await runTool({ name: "list_catalog_products", args: {} }, ctx(client));
    assert.equal(result.data_available, false, "a failed query is never a success");
    const serialized = JSON.stringify(result);
    assert.ok(serialized.includes("not allowed"), "the real error text is carried through");
    assert.ok(!serialized.includes("total_records"), "no totals are claimed alongside a failure");
  });

  it("an empty catalogue is genuinely zero — labelled, not silent", async () => {
    const { client } = mockClient({ total: 0, active: 0, inactive: 0, pageRows: [], pageCount: 0 });
    const result = await runTool({ name: "list_catalog_products", args: {} }, ctx(client));
    assert.equal(result.data_available, true, "an empty read is still a successful read");
    const data = (result as { data: Record<string, unknown> }).data;
    const pagination = data.pagination as Record<string, unknown>;
    assert.equal(pagination.total_records, 0);
    assert.equal(pagination.total_pages, 0);
    assert.equal(pagination.more, false);
    assert.ok(String(data.note).includes("zero products"), "zero is stated explicitly, with its source");
  });

  it("search reaches SQL with sanitised wildcards", async () => {
    const { client, log } = mockClient({ total: 1, active: 1, inactive: 0, pageRows: [], pageCount: 1 });
    await runTool({ name: "list_catalog_products", args: { search: "%sneaker,_(x)" } }, ctx(client));
    const ilike = log.flatMap((rec) => rec.ops).find((op) => op.startsWith("ilike:"));
    assert.ok(ilike, "the search becomes an ilike on name");
    assert.equal(ilike, "ilike:name=%sneaker x%", "raw % _ ( ) are stripped before the pattern is built");
  });

  it("stays inside the shop's own tables — supplier and import data never appear", () => {
    const start = toolsSrc.indexOf("async function listCatalogProducts");
    const end = toolsSrc.indexOf("async function catalogSummary");
    assert.ok(start > 0 && end > start, "the function is in the source");
    const block = toolsSrc.slice(start, end);
    for (const table of ['from("products")', 'from("categories")', 'from("subcategories")']) {
      assert.ok(block.includes(table), `queries ${table}`);
    }
    assert.ok(!/from\("suppliers?"\)/i.test(block), "no supplier table is queried");
    assert.ok(!block.includes("supplier_cost"), "no supplier cost field is read");
    assert.ok(!/from\(".*import.*"\)/i.test(block), "no import/queue table is queried");
    assert.ok(block.includes("not NEXTVO products"), "the payload states the exclusion");
  });

  it("is registered for both surfaces with a dispatch case", () => {
    assert.ok(toolsSrc.includes('| "list_catalog_products"'), "in the ToolName union");
    assert.ok(toolsSrc.includes('case "list_catalog_products"'), "dispatch case exists");
    assert.ok(CHAT_TOOLS.has("list_catalog_products"), "chat can list products");
    assert.ok(CALL_TOOLS.has("list_catalog_products"), "a call can list products");
  });
});

describe("catalog_summary — exact counts retained", () => {
  it("returns exact totals with their source", async () => {
    const { client } = mockClient({ total: 18, active: 14, inactive: 4 });
    const result = await runTool({ name: "catalog_summary", args: {} }, ctx(client));
    assert.equal(result.data_available, true);
    const data = (result as { data: Record<string, unknown> }).data;
    assert.equal(data.total_products, 18);
    assert.equal(data.active_products, 14);
    assert.equal(data.inactive_products, 4);
    assert.ok(String(data.source).includes("exact count"), "the source line says the counts are exact");
  });

  it("fails honestly when the count cannot be read", async () => {
    const { client } = mockClient({ failOn: "products" });
    const result = await runTool({ name: "catalog_summary", args: {} }, ctx(client));
    assert.equal(result.data_available, false);
    assert.ok(JSON.stringify(result).includes("not allowed"));
  });
});
