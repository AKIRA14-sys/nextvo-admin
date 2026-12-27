async function sha256(blob: Blob): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return new Uint8Array(digest);
}

/**
 * A stable Storage path can be reused after a lost upload response only when the
 * stored bytes are identical to the file that is still in the form.
 */
export async function uploadedImageMatches(file: Blob, stored: Blob): Promise<boolean> {
  if (file.size !== stored.size) return false;
  const [expected, actual] = await Promise.all([sha256(file), sha256(stored)]);
  return expected.every((byte, index) => byte === actual[index]);
}
