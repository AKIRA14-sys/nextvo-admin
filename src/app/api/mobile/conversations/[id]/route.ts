import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isUuid, loadConversationPage } from "@/lib/server/zenitsu/history";

/**
 * GET /api/mobile/conversations/{id} — one conversation's messages, oldest first.
 *
 * The RPC (`nextvo_zenitsu_get_messages`) checks both admin rights and ownership, so a
 * conversation id is not treated as authority: guessing one returns 404.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That conversation id is not valid." }, 400);

  const url = new URL(request.url);
  const limitParam = Number(url.searchParams.get("limit") ?? 40);
  const beforeRaw = url.searchParams.get("before");
  const before = beforeRaw ? Number(beforeRaw) : undefined;

  try {
    const page = await loadConversationPage(context.supabase, id, {
      limit: Number.isFinite(limitParam) ? limitParam : 40,
      before: before !== undefined && Number.isFinite(before) ? before : undefined,
    });
    if (!page.conversation) return json({ error: "That conversation does not exist." }, 404);
    return json({
      conversation: {
        id: page.conversation.id,
        title: page.conversation.title,
        archivedAt: page.conversation.archived_at,
        messageCount: Number(page.conversation.message_count ?? 0),
      },
      messages: page.messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        provider: message.provider,
        model: message.model,
        createdAt: message.created_at,
      })),
      hasMore: page.has_more,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not load that conversation." }, 500);
  }
}
