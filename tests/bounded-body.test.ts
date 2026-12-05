import assert from "node:assert/strict";
import test from "node:test";
import {
  assertDeclaredSize,
  BodyLimitError,
  readBoundedBytes,
  readBoundedForm,
  readBoundedJson,
} from "../src/lib/server/bounded-body";

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function requestWith(body: ReadableStream<Uint8Array> | null, headers: Record<string, string>): Request {
  return new Request("https://admin.example/api/test", {
    method: "POST",
    body,
    headers,
    duplex: "half",
  } as RequestInit);
}

test("bounded reader aborts a stream that exceeds the cap", async () => {
  // 4 chunks of 512 bytes against a 1000-byte cap: the reader must stop as soon
  // as the running total passes the limit, not after buffering everything.
  const chunk = new Uint8Array(512).fill(65);
  await assert.rejects(
    readBoundedBytes(streamOf([chunk, chunk, chunk, chunk]), 1000),
    (error: unknown) => error instanceof BodyLimitError && error.status === 413,
  );
});

test("bounded reader returns the exact bytes under the cap", async () => {
  const bytes = await readBoundedBytes(streamOf([new TextEncoder().encode("ab"), new TextEncoder().encode("cd")]), 100);
  assert.equal(new TextDecoder().decode(bytes), "abcd");
});

test("a chunked JSON request without Content-Length is still capped", async () => {
  // Regression: the share endpoint trusted Content-Length only, so a chunked
  // upload could buffer an unbounded body before the size check ran.
  const oversized = new Uint8Array(9000).fill(65);
  await assert.rejects(
    readBoundedJson(requestWith(streamOf([oversized]), { "content-type": "application/json" }), {
      maxBytes: 4096,
      contentType: "application/json",
      contentTypeMessage: "json only",
      invalidJsonMessage: "bad json",
    }),
    (error: unknown) => error instanceof BodyLimitError && error.status === 413,
  );
});

test("declared oversize Content-Length is rejected before reading", async () => {
  // The guard is synchronous, so a known-oversize body is refused without any
  // stream work. (A Request made from a stream may start pulling on its own, so
  // the no-read property is asserted on the guard rather than through Request.)
  assert.throws(
    () => assertDeclaredSize("999999", 4096),
    (error: unknown) => error instanceof BodyLimitError && error.status === 413,
  );
  assert.doesNotThrow(() => assertDeclaredSize(null, 4096));
  assert.doesNotThrow(() => assertDeclaredSize("100", 4096));

  await assert.rejects(
    readBoundedJson(
      requestWith(streamOf([new TextEncoder().encode("{}")]), {
        "content-type": "application/json",
        "content-length": "999999",
      }),
      {
        maxBytes: 4096,
        contentType: "application/json",
        contentTypeMessage: "json only",
        invalidJsonMessage: "bad json",
      },
    ),
    (error: unknown) => error instanceof BodyLimitError && error.status === 413,
  );
});

test("urlencoded form bodies are parsed only after the cap is enforced", async () => {
  const form = new URLSearchParams({ text: JSON.stringify({ hello: "world" }) }).toString();
  const parsed = await readBoundedForm(
    requestWith(streamOf([new TextEncoder().encode(form)]), {
      "content-type": "application/x-www-form-urlencoded",
    }),
    4096,
    "too large",
  );
  assert.equal(parsed.get("text"), JSON.stringify({ hello: "world" }));

  await assert.rejects(
    readBoundedForm(
      requestWith(streamOf([new Uint8Array(9000).fill(65)]), { "content-type": "application/x-www-form-urlencoded" }),
      4096,
      "too large",
    ),
    /too large/,
  );
});

test("wrong content type is rejected with 415", async () => {
  await assert.rejects(
    readBoundedJson(requestWith(streamOf([new TextEncoder().encode("{}")]), { "content-type": "text/plain" }), {
      maxBytes: 4096,
      contentType: "application/json",
      contentTypeMessage: "json only",
      invalidJsonMessage: "bad json",
    }),
    (error: unknown) => error instanceof BodyLimitError && error.status === 415,
  );
});
