import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  PRODUCT_VIDEO_BUCKET,
  productVideoExtension,
  validateProductVideoFile,
  validateProductVideoHeader,
} from "@/lib/product-video";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "private, no-store, max-age=0" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

export async function POST(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured." }, 503);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ error: "Administrator access required." }, 403);
  const admin = getSupabaseAdminClient();
  if (!admin) return json({ error: "Private video Storage is not configured on the server." }, 503);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "Send the video as multipart form data." }, 400);
  }
  const file = form.get("file");
  const uploadId = form.get("upload_id");
  if (!(file instanceof File) || typeof uploadId !== "string" || !uuid.test(uploadId)) {
    return json({ error: "Choose a video and provide a valid upload ID." }, 400);
  }
  const fileError = validateProductVideoFile(file);
  if (fileError) return json({ error: fileError }, 400);
  try {
    productVideoExtension(file.type);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Choose MP4 or WebM." }, 400);
  }
  const header = new Uint8Array(await file.slice(0, 65_536).arrayBuffer());
  const headerError = validateProductVideoHeader(header, file.type);
  if (headerError) return json({ error: headerError }, 400);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = `${user.id}/${uploadId}.${productVideoExtension(file.type)}`;
  const storage = admin.storage.from(PRODUCT_VIDEO_BUCKET);
  try {
    const { error: uploadError } = await storage.upload(path, bytes, {
      contentType: file.type,
      upsert: false,
      cacheControl: "3600",
    });
    if (uploadError) {
      const duplicate =
        Number((uploadError as { statusCode?: unknown }).statusCode) === 409 ||
        /already exists|duplicate/i.test(uploadError.message);
      if (!duplicate) throw uploadError;
      // A stable client upload ID makes a retry after a lost response safe. Reuse
      // the object only when its bytes are identical; never overwrite a different file.
      const { data: existing, error: downloadError } = await storage.download(path);
      if (downloadError || !existing) throw uploadError;
      const existingDigest = createHash("sha256")
        .update(new Uint8Array(await existing.arrayBuffer()))
        .digest("hex");
      if (existingDigest !== digest) {
        return json({ error: "This upload ID already belongs to a different video. Choose the file again." }, 409);
      }
    }
    const { data: signed, error: signedError } = await storage.createSignedUrl(path, 3600);
    if (signedError || !signed?.signedUrl) throw signedError || new Error("Could not create a preview URL.");
    return json({
      storage_path: path,
      preview_url: signed.signedUrl,
      mime_type: file.type,
      size_bytes: file.size,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "The private video could not be uploaded." }, 502);
  }
}
