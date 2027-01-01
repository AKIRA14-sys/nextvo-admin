import { NextResponse, type NextRequest } from "next/server";
import {
  getProductVideoUrlError,
  normalizeProductVideoUrl,
  PRODUCT_VIDEO_BUCKET,
  validProductVideoStoragePath,
} from "@/lib/product-video";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function notPublic() {
  return NextResponse.json({ error: "Video is not publicly available." }, { status: 404 });
}

/**
 * Public playback is a redirect, not a proxy for private Admin files. Every request
 * rechecks the video and product state; a signed URL is issued only after all checks.
 */
export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  if (!uuid.test(id)) return notPublic();
  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ error: "Public video playback is not configured." }, { status: 503 });

  const { data: video, error: videoError } = await admin
    .from("product_videos")
    .select("id,product_id,source_type,video_url,storage_path,status,active")
    .eq("id", id)
    .maybeSingle();
  if (videoError) return NextResponse.json({ error: "Video playback is unavailable." }, { status: 503 });
  if (!video || video.status !== "approved" || video.active !== true) return notPublic();

  const { data: product, error: productError } = await admin
    .from("products")
    .select("active")
    .eq("id", video.product_id)
    .maybeSingle();
  if (productError) return NextResponse.json({ error: "Video playback is unavailable." }, { status: 503 });
  if (!product?.active) return notPublic();
  const { data: details, error: detailsError } = await admin
    .from("nextvo_admin_product_details")
    .select("status")
    .eq("product_id", video.product_id)
    .maybeSingle();
  if (detailsError) return NextResponse.json({ error: "Video playback is unavailable." }, { status: 503 });
  if (details?.status !== "published") return notPublic();

  let destination: string;
  if (video.source_type === "url") {
    const raw = typeof video.video_url === "string" ? video.video_url : "";
    if (getProductVideoUrlError(raw)) return notPublic();
    destination = normalizeProductVideoUrl(raw);
  } else if (video.source_type === "upload" && validProductVideoStoragePath(video.storage_path)) {
    const { data: signed, error } = await admin.storage
      .from(PRODUCT_VIDEO_BUCKET)
      .createSignedUrl(video.storage_path, 300);
    if (error || !signed?.signedUrl) return notPublic();
    destination = signed.signedUrl;
  } else {
    return notPublic();
  }

  const response = NextResponse.redirect(destination, 302);
  // This response is public only after the approval/product checks above. Do not
  // label it private or cache a signed redirect for a later authorization state.
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}
