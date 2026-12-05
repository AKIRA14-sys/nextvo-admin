/**
 * Byte-bounded reading of request bodies.
 *
 * `request.formData()` and `request.json()` buffer the whole body before any
 * application check runs, so a caller that can omit `Content-Length` (chunked
 * transfer encoding) can stream arbitrary bytes into the function's memory.
 * Every route that accepts a body must read it through here instead.
 */

export class BodyLimitError extends Error {
  readonly status: number;

  constructor(message: string, status = 413) {
    super(message);
    this.name = "BodyLimitError";
    this.status = status;
  }
}

/** Reads a byte stream, aborting as soon as `maxBytes` is exceeded. */
export async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  tooLargeMessage = "Request body is too large.",
): Promise<Uint8Array> {
  if (!body) throw new BodyLimitError("Provide a request body.", 400);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyLimitError(tooLargeMessage);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Rejects a request whose declared Content-Length already exceeds the limit. */
export function assertDeclaredSize(
  contentLength: string | null,
  maxBytes: number,
  tooLargeMessage = "Request body is too large.",
): void {
  const declared = Number(contentLength || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BodyLimitError(tooLargeMessage);
  }
}

export type BoundedJsonOptions = {
  maxBytes: number;
  /** Expected content type prefix, for example "application/json". */
  contentType: string;
  contentTypeMessage: string;
  tooLargeMessage?: string;
  invalidJsonMessage: string;
};

/** Reads and parses a size-bounded JSON request body. */
export async function readBoundedJson(request: Request, options: BoundedJsonOptions): Promise<unknown> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith(options.contentType)) {
    throw new BodyLimitError(options.contentTypeMessage, 415);
  }
  assertDeclaredSize(request.headers.get("content-length"), options.maxBytes, options.tooLargeMessage);
  const bytes = await readBoundedBytes(request.body, options.maxBytes, options.tooLargeMessage);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new BodyLimitError(options.invalidJsonMessage, 400);
  }
}

/** Reads a size-bounded `application/x-www-form-urlencoded` body. */
export async function readBoundedForm(request: Request, maxBytes: number, tooLargeMessage: string): Promise<FormData> {
  assertDeclaredSize(request.headers.get("content-length"), maxBytes, tooLargeMessage);
  const bytes = await readBoundedBytes(request.body, maxBytes, tooLargeMessage);
  return new Response(new Blob([bytes as BlobPart]), {
    headers: { "Content-Type": request.headers.get("content-type") || "application/x-www-form-urlencoded" },
  }).formData();
}
