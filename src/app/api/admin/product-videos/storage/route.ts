import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { PRODUCT_VIDEO_BUCKET, validProductVideoStoragePath } from "@/lib/product-video";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ path: z.string().max(1000) });

export async function DELETE(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user))
    return NextResponse.json({ error: "Administrator access required." }, { status: 403 });
  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes: 4096,
      contentType: "application/json",
      contentTypeMessage: "Send the private Storage path as JSON.",
      invalidJsonMessage: "Provide valid JSON.",
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof BodyLimitError ? error.message : "Provide valid JSON." },
      { status: error instanceof BodyLimitError ? error.status : 400 },
    );
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success || !validProductVideoStoragePath(parsed.data.path))
    return NextResponse.json({ error: "Invalid private video path." }, { status: 400 });
  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ error: "Private video Storage is not configured." }, { status: 503 });
  const { error } = await admin.storage.from(PRODUCT_VIDEO_BUCKET).remove([parsed.data.path]);
  if (error) return NextResponse.json({ error: "The private video could not be removed." }, { status: 502 });
  return NextResponse.json({ removed: true }, { headers: { "Cache-Control": "private, no-store" } });
}
