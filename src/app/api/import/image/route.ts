import { createHash, randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { validateProductImage } from "@/lib/image-validation";
import { fetchPublicResource } from "@/lib/server/safe-remote-fetch";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import {
  ImportDiagnosticError,
  logImportFailure,
  publicImportDiagnostic,
  sanitizedSupplierHost,
} from "@/lib/server/import-diagnostics";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ url: z.string().trim().url().max(2048), rightsConfirmed: z.literal(true) });
const maxBodyBytes = 4096;
const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...noStore, ...extraHeaders } });
}

export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  const startedAt = Date.now();
  const responseHeaders = { "X-Request-ID": requestId };
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured.", request_id: requestId }, 503, responseHeaders);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user))
    return json({ error: "Administrator access required.", request_id: requestId }, 403, responseHeaders);

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes: maxBodyBytes,
      contentType: "application/json",
      contentTypeMessage: "Send a JSON image URL and rights confirmation.",
      invalidJsonMessage: "Provide valid JSON containing an image URL.",
    });
  } catch (error) {
    const status = error instanceof BodyLimitError ? error.status : 400;
    return json(
      { error: error instanceof Error ? error.message : "Invalid request.", request_id: requestId },
      status,
      responseHeaders,
    );
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success)
    return json(
      { error: "Confirm image usage rights and provide a valid HTTPS image URL.", request_id: requestId },
      400,
      responseHeaders,
    );

  const { data: allowed, error: rateLimitError } = await supabase.rpc("nextvo_consume_import_rate_limit", {
    p_window_seconds: 60,
    p_max_requests: 10,
  });
  if (rateLimitError)
    return json(
      {
        error: "Importer throttling is unavailable. Check the existing Admin rate-limit function and permissions.",
        request_id: requestId,
      },
      503,
      responseHeaders,
    );
  if (allowed !== true)
    return json(
      { error: "Image import limit reached. Wait one minute before trying again.", request_id: requestId },
      429,
      {
        ...responseHeaders,
        "Retry-After": "60",
      },
    );

  try {
    const fetched = await fetchPublicResource(new URL(parsed.data.url), {
      maxBytes: 5 * 1024 * 1024,
      timeoutMs: 12_000,
      maxRedirects: 2,
      accept: "image/jpeg,image/png,image/webp,image/avif",
      userAgent: "NEXTVO-Admin-Image-Import/1.0 (+administrator-request)",
    });
    let mime: string;
    try {
      mime = validateProductImage(fetched.body, fetched.contentType);
    } catch (error) {
      throw new ImportDiagnosticError("image_validation_failure", error);
    }
    const extension = (
      { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/avif": "avif" } as const
    )[mime as "image/jpeg" | "image/png" | "image/webp" | "image/avif"];
    const digest = createHash("sha256").update(fetched.body).digest("hex");
    const filename = `${digest}.${extension}`;
    const objectPath = `imported/${filename}`;
    const storage = supabase.storage.from("product-images");
    const { error: uploadError } = await storage.upload(objectPath, fetched.body, {
      upsert: false,
      cacheControl: "31536000",
      contentType: mime,
    });

    if (uploadError) {
      const { data: existing, error: listError } = await storage.list("imported", { search: filename, limit: 100 });
      if (listError || !existing?.some((file) => file.name === filename)) {
        throw new ImportDiagnosticError("storage_failure", uploadError);
      }
    }

    const { data } = storage.getPublicUrl(objectPath);
    return json(
      {
        image_url: data.publicUrl,
        source_url: parsed.data.url,
        duplicate: Boolean(uploadError),
        request_id: requestId,
      },
      200,
      responseHeaders,
    );
  } catch (error) {
    logImportFailure({
      requestId,
      operation: "image",
      supplierHost: sanitizedSupplierHost(new URL(parsed.data.url)),
      error,
      elapsedMs: Date.now() - startedAt,
    });
    const diagnostic = publicImportDiagnostic(error, requestId);
    return json({ error: diagnostic.message, code: diagnostic.code, request_id: requestId }, 422, responseHeaders);
  }
}
