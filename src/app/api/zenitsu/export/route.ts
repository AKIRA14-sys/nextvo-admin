import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Full backup of this admin's conversations and messages. */
export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { data, error } = await context.supabase.rpc("nextvo_zenitsu_export_all");
  if (error) {
    const status = /does not exist/i.test(error.message) ? 503 : 500;
    return json({ error: error.message }, status);
  }

  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="zenitsu-history-${stamp}.json"`,
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}
