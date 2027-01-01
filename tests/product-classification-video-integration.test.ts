import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const compact = (path: string) => read(path).replace(/\s+/g, " ");

test("the existing editor save path carries independent taxonomy, classification, video and pre-order data", () => {
  const editor = compact("src/app/(admin)/products/[id]/page.tsx");
  assert.match(editor, /category_id: form\.category_id/);
  assert.match(editor, /subcategory_id: form\.subcategory_id \|\| null/);
  assert.match(editor, /\.\.\.problemSolvingRpcFields\(form\)/);
  assert.match(editor, /p_product: product/);
  assert.match(editor, /p_private: privateData/);
  assert.match(editor, /p_preorder: preorderConfig/);
  assert.match(editor, /\.\.\.\(videoRpcConfig \? \{ video: videoRpcConfig \} : \{\}\)/);
  assert.match(editor, /\.from\("product_videos"\)/);
  assert.match(editor, /\.eq\("is_primary", true\)/);
});

test("new, handoff and import flows do not opt into Problem-Solving or publication", () => {
  const editor = compact("src/app/(admin)/products/[id]/page.tsx");
  const importer = compact("src/app/(admin)/import/page.tsx");
  assert.match(editor, /\.\.\.initialProductClassification\(\),/);
  assert.match(editor, /\.\.\.initialForm,/);
  assert.match(editor, /status: "draft",/);
  assert.doesNotMatch(importer, /is_problem_solving\s*:\s*true/);
  assert.doesNotMatch(importer, /problem_solving_subcategory_id\s*:/);
});

test("private preview requires Admin and a registered video; public playback rechecks every visibility gate", () => {
  const preview = compact("src/app/api/admin/product-videos/preview/route.ts");
  assert.match(preview, /isAuthorizedAdmin\(user\)/);
  assert.match(preview, /\.eq\("storage_path", path\)/);
  assert.match(preview, /createSignedUrl\(path, 300\)/);

  const publicRoute = compact("src/app/api/public/product-videos/[id]/route.ts");
  assert.match(publicRoute, /video\.status !== "approved"/);
  assert.match(publicRoute, /video\.active !== true/);
  assert.match(publicRoute, /!product\?\.active/);
  assert.match(publicRoute, /details\?\.status !== "published"/);
  assert.match(publicRoute, /Cache-Control", "no-store"/);
});

test("product deletion discovers private video objects before the existing cascade", () => {
  const list = compact("src/app/(admin)/products/page.tsx");
  const videoRead = list.indexOf("nextvo_admin_product_video_storage_paths");
  const deleteRpc = list.indexOf('nextvo_admin_delete_product", { p_product_id: p.id }');
  assert.ok(videoRead >= 0, "private video paths are not read");
  assert.ok(deleteRpc > videoRead, "the product cascade happens before video path discovery");
  assert.match(list, /removeAdminProductVideo/);
});
