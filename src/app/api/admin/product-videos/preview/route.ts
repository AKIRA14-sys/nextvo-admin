import { NextResponse, type NextRequest } from "next/server";
import { PRODUCT_VIDEO_BUCKET, validProductVideoStoragePath } from "@/lib/product-video";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user))
    return NextResponse.json({ error: "Administrator access required." }, { status: 403 });
  const path = request.nextUrl.searchParams.get("path") || "";
  if (!validProductVideoStoragePath(path))
    return NextResponse.json({ error: "Invalid private video path." }, { status: 400 });
  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ error: "Private video Storage is not configured." }, { status: 503 });
  const { data: video, error: videoError } = await admin
    .from("product_videos")
    .select("storage_path")
    .eq("storage_path", path)
    .maybeSingle();
  if (videoError || !video)
    return NextResponse.json({ error: "Private video preview is unavailable." }, { status: 404 });
  const { data, error } = await admin.storage.from(PRODUCT_VIDEO_BUCKET).createSignedUrl(path, 300);
  if (error || !data?.signedUrl)
    return NextResponse.json({ error: "The private video preview is unavailable." }, { status: 404 });
  return NextResponse.json({ url: data.signedUrl }, { headers: { "Cache-Control": "private, no-store, max-age=0" } });
}
