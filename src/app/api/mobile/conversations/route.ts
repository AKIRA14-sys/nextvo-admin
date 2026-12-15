import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { readListQuery } from "@/lib/server/mobile/validation";
import { listConversations } from "@/lib/server/zenitsu/history";

/**
 * GET /api/mobile/conversations — this admin's chat history, paged.
 *
 * Ownership is enforced inside `nextvo_zenitsu_list_conversations` (admin_id = auth.uid()),
 * not by filtering here, so a guessed or forged id cannot surface another admin's thread.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  let query: { q?: string; limit: number; offset: number };
  try {
    query = readListQuery(request.url);
  } catch {
    return json({ error: "That search is not valid." }, 400);
  }

  try {
    const conversations = await listConversations(context.supabase, {
      search: query.q ?? null,
      limit: query.limit,
      offset: query.offset,
    });
    return json({
      conversations: conversations.map((row) => ({
        id: row.id,
        title: row.title,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastMessageAt: row.last_message_at,
        messageCount: Number(row.message_count ?? 0),
        snippet: row.snippet,
      })),
      hasMore: conversations.length === query.limit,
      query: query.q ?? null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not list conversations.";
    const status = /not set up|does not exist/i.test(message) ? 503 : 500;
    return json({ error: message }, status);
  }
}
