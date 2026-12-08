import type { NextRequest } from "next/server";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid } from "@/lib/server/zenitsu/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Exports one conversation as JSON.
 *
 * Requirement 1.4 asks for a way to get history out. This is a read, so it is a plain GET
 * returning a downloadable file rather than a button that writes anywhere.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That conversation id is not valid." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_zenitsu_export_conversation", { p_id: id });
  if (error) {
    const status = /does not exist/i.test(error.message) ? 404 : 500;
    return json({ error: error.message }, status);
  }

  const title = ((data as { conversation?: { title?: string } })?.conversation?.title ?? "conversation")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60)
    .toLowerCase();

  return new Response(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="zenitsu-${title || "conversation"}-${id.slice(0, 8)}.json"`,
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}
