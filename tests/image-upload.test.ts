import assert from "node:assert/strict";
import test from "node:test";
import { uploadedImageMatches } from "../src/lib/image-upload";

test("a lost upload response may reuse only byte-identical stored content", async () => {
  const file = new Blob(["selected image bytes"], { type: "image/webp" });
  assert.equal(await uploadedImageMatches(file, new Blob(["selected image bytes"])), true);
  assert.equal(await uploadedImageMatches(file, new Blob(["different image bytes"])), false);
  assert.equal(await uploadedImageMatches(file, new Blob(["short"])), false);
});
