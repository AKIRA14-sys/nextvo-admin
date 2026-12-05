import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/share/receive/route";
import { createProductHandoff } from "../src/lib/product-handoff";

function shareRequest(contentType: string, body: BodyInit, headers: Record<string, string> = {}) {
  return new NextRequest("https://admin.example/api/share/receive", {
    method: "POST",
    headers: { "content-type": contentType, ...headers },
    body,
  });
}

function validDraftText() {
  const draft = createProductHandoff(
    [
      {
        schema: "com.nextvo.product-draft.v1",
        url: "https://www.supplier.test-domain.example.org/item",
        supplier_host: "www.supplier.test-domain.example.org",
        captured_at: new Date().toISOString(),
        history_id: null,
        title: "Shared item",
        brand: null,
        price: "10.00",
        currency: "USD",
        original_price: null,
        description: "Shared",
        images: [],
        features: [],
        specifications: {},
        variations: [],
        sku: null,
        availability: null,
        category: null,
        seller: "Supplier",
      },
    ],
    { title: "Shared item", supplier_reference_price: "10.00", supplier_reference_currency: "USD" },
  );
  assert.ok(draft, "fixture draft must validate");
  return JSON.stringify(draft);
}

test("a valid shared draft is redirected with the payload in the fragment", async () => {
  const response = await POST(
    shareRequest("application/x-www-form-urlencoded", new URLSearchParams({ text: validDraftText() }).toString()),
  );
  assert.equal(response.status, 303);
  const location = response.headers.get("location") || "";
  assert.match(location, /\/share\/receive#draft=/);
  // The draft must never reach a server log or referrer in the query string.
  assert.ok(!location.includes("?draft="));
  assert.equal(response.headers.get("cache-control"), "no-store, private, max-age=0");
});

test("multipart shares are refused instead of being buffered", async () => {
  const form = new FormData();
  form.set("text", validDraftText());
  const response = await POST(shareRequest("multipart/form-data; boundary=x", form));
  assert.equal(response.status, 415);
});

test("an oversized chunked share is rejected with 413", async () => {
  // No Content-Length header: the old implementation would buffer all of this.
  const oversized = new Uint8Array(200_000).fill(65);
  const response = await POST(shareRequest("application/x-www-form-urlencoded", oversized));
  assert.equal(response.status, 413);
});

test("malformed and expired payloads are rejected without redirecting", async () => {
  const notJson = await POST(
    shareRequest("application/x-www-form-urlencoded", new URLSearchParams({ text: "{" }).toString()),
  );
  assert.equal(notJson.status, 400);

  const expired = JSON.parse(validDraftText());
  expired.expires_at = new Date(Date.now() - 60_000).toISOString();
  const expiredResponse = await POST(
    shareRequest(
      "application/x-www-form-urlencoded",
      new URLSearchParams({ text: JSON.stringify(expired) }).toString(),
    ),
  );
  assert.equal(expiredResponse.status, 400);
});
