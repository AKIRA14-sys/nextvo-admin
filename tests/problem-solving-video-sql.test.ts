import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const migrationPath = new URL(
  "../supabase/migrations/20261229120000_nextvo_problem_solving_product_video.sql",
  import.meta.url,
);
const sql = readFileSync(migrationPath, "utf8");
const statements = sql
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n");

test("the additive migration seeds six separate Problem-Solving subcategories", () => {
  for (const name of [
    "Personal Care Solutions",
    "Kitchen & Food Solutions",
    "Home & Cleaning Solutions",
    "Smart Tech Solutions",
    "Daily Convenience",
    "Travel & Outdoor Solutions",
  ]) {
    assert.ok(sql.includes(name), name);
  }
  assert.match(sql, /create table if not exists public\.problem_solving_subcategories/);
  assert.doesNotMatch(statements, /insert into public\.(?:categories|subcategories)/i);
  assert.match(sql, /problem_solving_subcategory_id uuid/i);
  assert.match(sql, /is_problem_solving boolean not null default false/i);
});

test("classification constraints preserve normal taxonomy and require a selection for publication", () => {
  assert.match(sql, /nextvo_products_problem_solving_fk[\s\S]*?references public\.problem_solving_subcategories/i);
  assert.match(
    sql,
    /nextvo_products_problem_solving_clear_check[\s\S]*?is_problem_solving or problem_solving_subcategory_id is null/i,
  );
  assert.match(sql, /nextvo_products_problem_solving_publish_check[\s\S]*?not active/i);
  assert.match(sql, /active = true[\s\S]*?Choose an active Problem-Solving subcategory/i);
  assert.match(sql, /v_status = 'published'[\s\S]*?Choose a Problem-Solving subcategory before publishing/i);
});

test("video metadata has type/size constraints, one-primary extensibility and no binary column", () => {
  assert.match(sql, /create table if not exists public\.product_videos/);
  assert.match(sql, /mime_type in \('video\/mp4','video\/webm'\)/i);
  assert.match(sql, /size_bytes between 1 and 104857600/i);
  assert.match(sql, /nextvo_product_videos_one_primary_idx[\s\S]*?where is_primary/i);
  assert.doesNotMatch(statements, /\bbytea\b|\bbytea\s+/i);
  assert.match(sql, /storage_path text/i);
  assert.match(sql, /v_existing\.storage_path is distinct from v_storage_path/i);
  assert.match(sql, /signed-in administrator Storage prefix/i);
});

test("admin writes are guarded and public metadata excludes private storage and supplier fields", () => {
  for (const fn of ["nextvo_admin_save_product_video", "nextvo_admin_set_product_video_status"]) {
    assert.match(
      sql,
      new RegExp(`create or replace function public\\.${fn}[\\s\\S]*?security definer[\\s\\S]*?nextvo_is_admin`, "i"),
    );
  }
  assert.match(sql, /revoke all on public\.product_videos from anon, authenticated/i);
  assert.match(sql, /grant select on public\.product_videos to authenticated/i);
  const view = sql.slice(sql.indexOf("create or replace view public.nextvo_public_product_videos"));
  assert.match(view, /v\.status = 'approved' and v\.active = true/i);
  assert.match(view, /p\.active = true/i);
  assert.match(view, /d\.status = 'published'/i);
  assert.doesNotMatch(view.split("from public.product_videos")[0], /storage_path|supplier|created_by|approved_by/i);
  assert.match(view, /\/api\/public\/product-videos\//);
});

test("the existing five-argument pre-order wrapper is not replaced or duplicated", () => {
  assert.match(sql, /existing five-argument nextvo_admin_save_product_with_preorder RPC is kept/i);
  assert.doesNotMatch(statements, /create or replace function public\.nextvo_admin_save_product_with_preorder/i);
  assert.match(sql, /perform public\.nextvo_admin_save_product_video\(v_id, p_private -> 'video'\)/i);
  assert.match(sql, /p_product \? 'is_problem_solving'/i);
});
