import type { NextRequest } from "next/server";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { listConversations } from "@/lib/server/zenitsu/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Lists this admin's conversations.
 *
 * Ownership is enforced in the database function, not here: passing another admin's id
 * would return nothing rather than being filtered out client-side.
 */
export async function GET(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const params = request.nextUrl.searchParams;
  const archived = params.get("archived") === "true";
  const search = params.get("q");
  const limit = Number(params.get("limit") ?? 30);
  const offset = Number(params.get("offset") ?? 0);

  try {
    const conversations = await listConversations(context.supabase, {
      archived,
      search,
      limit: Number.isFinite(limit) ? limit : 30,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    return json({ conversations, archived, search: search ?? null, offset });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not list conversations.";
    // A missing migration is a setup problem, so it is not a 500.
    const status = /not set up|does not exist/i.test(message) ? 503 : 500;
    return json({ error: message }, status);
  }
}
