import assert from "node:assert/strict";
import test from "node:test";
import { collectProductStoragePaths, storageObjectPath } from "../src/lib/product-storage-paths";

const origin = "https://abc.supabase.co";
const publicUrl = (path: string) => `${origin}/storage/v1/object/public/product-images/${path}`;

test("storage paths are extracted only for this project's bucket", () => {
  assert.equal(storageObjectPath(publicUrl("user/a-original.webp"), origin), "user/a-original.webp");
  // Percent-encoded object names are decoded back to the stored key.
  assert.equal(storageObjectPath(publicUrl("user/a%20b.webp"), origin), "user/a b.webp");
  // Wrong origin, wrong bucket, wrong scheme, and junk are all ignored.
  assert.equal(
    storageObjectPath("https://other.supabase.co/storage/v1/object/public/product-images/x.webp", origin),
    null,
  );
  assert.equal(storageObjectPath(`${origin}/storage/v1/object/public/avatars/x.webp`, origin), null);
  assert.equal(storageObjectPath("https://cdn.example.com/product.jpg", origin), null);
  assert.equal(storageObjectPath("", origin), null);
  assert.equal(storageObjectPath(null, origin), null);
  assert.equal(storageObjectPath(42, origin), null);
});

test("collecting a product's paths covers gallery, card and background renditions", () => {
  const images = [
    publicUrl("u/1-original.webp"),
    publicUrl("u/1-nextvo-card.webp"),
    "https://cdn.example/external.jpg",
  ];
  const sourceMetadata = [
    {
      image_url: publicUrl("u/1-original.webp"),
      card_image_url: publicUrl("u/1-nextvo-card.webp"),
      selected_background_url: publicUrl("u/1-bg-bg1.webp"),
      background_options: [
        { image_url: publicUrl("u/1-bg-bg1.webp"), card_image_url: publicUrl("u/1-bg-bg1-nextvo-card.webp") },
      ],
    },
  ];

  const paths = collectProductStoragePaths(images, sourceMetadata, origin);

  assert.deepEqual(paths.sort(), [
    "u/1-bg-bg1-nextvo-card.webp",
    "u/1-bg-bg1.webp",
    "u/1-nextvo-card.webp",
    "u/1-original.webp",
  ]);
  assert.ok(!paths.some((path) => path.includes("external")), "external URLs must never be treated as Storage keys");
});

test("malformed private metadata cannot crash the delete flow", () => {
  assert.deepEqual(collectProductStoragePaths([], null, origin), []);
  assert.deepEqual(collectProductStoragePaths([], "not-an-array", origin), []);
  assert.deepEqual(collectProductStoragePaths([], [null, 1, "x", []], origin), []);
  assert.deepEqual(
    collectProductStoragePaths([publicUrl("u/a.webp")], [{ background_options: [null, "x", 2] }], origin),
    ["u/a.webp"],
  );
});
