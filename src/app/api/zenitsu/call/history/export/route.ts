import { NextResponse } from "next/server";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";

/**
 * STEP 8 — export one call.
 *
 * An attachment rather than JSON in the page, because the point of an export is a file the
 * owner keeps. Ownership is enforced inside `nextvo_call_export`: another admin's id and a
 * nonexistent one both come back as "does not exist", so the route cannot be used to test
 * whether a call id is real.
 */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return json({ error: "That call does not exist." }, 404);
  }

  const { data, error } = await context.supabase.rpc("nextvo_call_export", { p_id: id });
  if (error) return json({ error: "That call does not exist." }, 404);

  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="zenitsu-call-${id.slice(0, 8)}-${stamp}.json"`,
      "cache-control": "private, no-store, max-age=0",
    },
  });
}
