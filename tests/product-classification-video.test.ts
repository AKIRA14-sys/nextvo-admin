import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PRODUCT_CLASSIFICATION,
  getProblemSolvingClassificationError,
  initialProductClassification,
  problemSolvingRpcFields,
  withProblemSolvingEnabled,
} from "../src/lib/product-classification";
import { buildPreorderRpcConfig } from "../src/lib/product-save";
import {
  buildProductVideoRpcConfig,
  getProductVideoDraftError,
  getProductVideoUrlError,
  isPublicProductVideo,
  normalizeProductVideoUrl,
  sniffProductVideoMime,
  validateProductVideoFile,
  validateProductVideoHeader,
  type ProductVideoDraft,
} from "../src/lib/product-video";

const subcategory = "b0000000-0000-4000-8000-000000000001";
const validIds = [subcategory];

function video(overrides: Partial<ProductVideoDraft> = {}): ProductVideoDraft {
  return {
    id: "c0000000-0000-4000-8000-000000000001",
    sourceType: "upload",
    url: "blob:private-preview",
    storagePath: "admin/00000000-0000-4000-8000-000000000001.mp4",
    mimeType: "video/mp4",
    sizeBytes: 1024,
    posterUrl: "",
    thumbnailUrl: "",
    rightsConfirmed: true,
    status: "draft",
    active: false,
    uploadId: "d0000000-0000-4000-8000-000000000001",
    uploadStatus: "uploaded",
    ...overrides,
  };
}

test("Problem-Solving defaults off and OFF clears only its own relation", () => {
  assert.deepEqual(initialProductClassification(), { is_problem_solving: false, problem_solving_subcategory_id: "" });
  assert.notEqual(initialProductClassification(), DEFAULT_PRODUCT_CLASSIFICATION);
  const normal = { category_id: "normal-category", subcategory_id: "normal-subcategory" };
  const enabled = withProblemSolvingEnabled(
    { is_problem_solving: true, problem_solving_subcategory_id: subcategory },
    false,
  );
  assert.deepEqual(enabled, { is_problem_solving: false, problem_solving_subcategory_id: "" });
  assert.deepEqual(normal, { category_id: "normal-category", subcategory_id: "normal-subcategory" });
  assert.deepEqual(problemSolvingRpcFields(enabled), {
    is_problem_solving: false,
    problem_solving_subcategory_id: null,
  });
});

test("classification validation permits a draft but requires an active selection to publish", () => {
  assert.equal(
    getProblemSolvingClassificationError(
      { is_problem_solving: true, problem_solving_subcategory_id: "" },
      validIds,
      false,
    ),
    null,
  );
  assert.match(
    getProblemSolvingClassificationError(
      { is_problem_solving: true, problem_solving_subcategory_id: "" },
      validIds,
      true,
    ) || "",
    /before publishing/,
  );
  assert.equal(
    getProblemSolvingClassificationError(
      { is_problem_solving: true, problem_solving_subcategory_id: subcategory },
      validIds,
      true,
    ),
    null,
  );
  assert.match(
    getProblemSolvingClassificationError(
      { is_problem_solving: true, problem_solving_subcategory_id: "inactive" },
      validIds,
      false,
    ) || "",
    /active Problem-Solving/,
  );
  assert.match(
    getProblemSolvingClassificationError(
      { is_problem_solving: false, problem_solving_subcategory_id: subcategory },
      validIds,
      false,
    ) || "",
    /clear/,
  );
});

test("pre-order and Problem-Solving values remain independent in one save payload", () => {
  const preorder = buildPreorderRpcConfig({
    isPreorder: true,
    accepting: true,
    minDays: "10",
    maxDays: "20",
    message: "Ships later",
    supplierCost: "100",
    shippingCost: "20",
  });
  const classification = problemSolvingRpcFields({
    is_problem_solving: true,
    problem_solving_subcategory_id: subcategory,
  });
  assert.equal(preorder.fulfilment_type, "pre_order");
  assert.equal(preorder.preorder_enabled, true);
  assert.equal(classification.is_problem_solving, true);
  assert.equal(classification.problem_solving_subcategory_id, subcategory);
  assert.equal("problem_solving_subcategory_id" in preorder, false);
  assert.equal("fulfilment_type" in classification, false);
});

test("video file validation accepts only non-empty MP4/WebM within 100 MB", () => {
  assert.equal(validateProductVideoFile({ name: "demo.mp4", type: "video/mp4", size: 100 }), null);
  assert.equal(validateProductVideoFile({ name: "demo.webm", type: "video/webm", size: 100 }), null);
  assert.match(validateProductVideoFile({ name: "demo.avi", type: "video/x-msvideo", size: 100 }) || "", /MP4.*WebM/);
  assert.match(validateProductVideoFile({ name: "empty.mp4", type: "video/mp4", size: 0 }) || "", /non-empty/);
  assert.match(
    validateProductVideoFile({ name: "large.mp4", type: "video/mp4", size: 100 * 1024 * 1024 + 1 }) || "",
    /100 MB/,
  );
});

test("container signatures are checked instead of trusting MIME declarations", () => {
  const mp4 = new Uint8Array(24);
  new DataView(mp4.buffer).setUint32(0, 24);
  mp4.set(new TextEncoder().encode("ftypisom"), 4);
  assert.equal(sniffProductVideoMime(mp4), "video/mp4");
  assert.equal(validateProductVideoHeader(mp4, "video/mp4"), null);
  assert.match(validateProductVideoHeader(mp4, "video/webm") || "", /signature/);

  const leadingFree = new Uint8Array(32);
  const view = new DataView(leadingFree.buffer);
  view.setUint32(0, 8);
  leadingFree.set(new TextEncoder().encode("free"), 4);
  view.setUint32(8, 24);
  leadingFree.set(new TextEncoder().encode("ftypisom"), 12);
  assert.equal(sniffProductVideoMime(leadingFree), "video/mp4");

  const quicktime = mp4.slice();
  quicktime.set(new TextEncoder().encode("qt  "), 8);
  assert.equal(sniffProductVideoMime(quicktime), null);
  const mp42 = mp4.slice();
  mp42.set(new TextEncoder().encode("mp42"), 8);
  assert.equal(sniffProductVideoMime(mp42), "video/mp4");

  const webm = new Uint8Array(32);
  webm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  webm.set(new TextEncoder().encode("webm"), 12);
  assert.equal(sniffProductVideoMime(webm), "video/webm");
  assert.equal(sniffProductVideoMime(new Uint8Array([1, 2, 3])), null);
});

test("trusted video and poster URLs reject credentials and private destinations", () => {
  assert.equal(normalizeProductVideoUrl("https://cdn.example.com/demo.mp4"), "https://cdn.example.com/demo.mp4");
  for (const value of [
    "http://cdn.example.com/demo.mp4",
    "https://user:secret@cdn.example.com/demo.mp4",
    "https://localhost/demo.mp4",
    "https://127.0.0.1/demo.mp4",
    "https://10.0.0.2/demo.mp4",
    "not a url",
  ]) {
    assert.ok(getProductVideoUrlError(value), value);
  }
});

test("upload RPC metadata contains a private path, never binary or a blob URL", () => {
  const config = buildProductVideoRpcConfig(video(), null, true);
  assert.deepEqual(config, {
    action: "upsert",
    id: "c0000000-0000-4000-8000-000000000001",
    video: {
      source_type: "upload",
      video_url: null,
      storage_path: "admin/00000000-0000-4000-8000-000000000001.mp4",
      poster_url: null,
      thumbnail_url: null,
      mime_type: "video/mp4",
      size_bytes: 1024,
      rights_confirmed: true,
    },
  });
  assert.doesNotMatch(JSON.stringify(config), /blob:|bytea|binary/i);
  assert.throws(
    () => buildProductVideoRpcConfig(video({ storagePath: undefined, file: undefined }), null, true),
    /not been uploaded|Choose a video/,
  );
});

test("external URLs require rights and replacement/removal have explicit payloads", () => {
  const external = video({
    sourceType: "url",
    url: "https://cdn.example.com/demo.mp4",
    storagePath: undefined,
    mimeType: "",
    sizeBytes: 0,
    rightsConfirmed: false,
  });
  assert.match(getProductVideoDraftError(external) || "", /permission/);
  assert.throws(() => buildProductVideoRpcConfig(external, null, true), /permission/);
  const approvedExternal = { ...external, rightsConfirmed: true };
  assert.equal(buildProductVideoRpcConfig(approvedExternal, null, true)?.action, "upsert");
  // Replacing a loaded video retains its row ID so the SQL writer updates that same
  // primary row and immediately deactivates it for a fresh approval review.
  assert.equal(
    buildProductVideoRpcConfig(
      { ...approvedExternal, id: external.id, url: "https://cdn.example.com/replacement.webm" },
      video(),
      true,
    )?.id,
    external.id,
  );
  assert.deepEqual(buildProductVideoRpcConfig(null, video(), true), {
    action: "remove",
    id: "c0000000-0000-4000-8000-000000000001",
  });
  assert.equal(buildProductVideoRpcConfig(null, null, true), null);
});

test("unchanged saves preserve video and only approved active published videos are public", () => {
  const saved = video({ status: "approved", active: true });
  assert.equal(buildProductVideoRpcConfig(saved, saved, false), null);
  assert.equal(isPublicProductVideo(saved, true, "published"), true);
  assert.equal(isPublicProductVideo(saved, false, "published"), false);
  assert.equal(isPublicProductVideo(saved, true, "draft"), false);
  assert.equal(isPublicProductVideo({ ...saved, status: "draft" }, true, "published"), false);
  assert.equal(isPublicProductVideo({ ...saved, active: false }, true, "published"), false);
});
