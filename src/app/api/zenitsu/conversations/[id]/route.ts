import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid, loadConversationPage } from "@/lib/server/zenitsu/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One conversation: read a page, rename it, archive or restore it.
 *
 * Every operation is scoped to the signed-in admin in SQL. A conversation id is not
 * treated as authority — guessing one returns 404, and every definer function also
 * verifies `admin_id = auth.uid()`.
 */

type Params = { params: Promise<{ id: string }> };

/** GET /api/zenitsu/conversations/{id}?limit=40&before=<message id> */
export async function GET(request: NextRequest, { params }: Params) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That conversation id is not valid." }, 400);

  const search = request.nextUrl.searchParams;
  const limit = Number(search.get("limit") ?? 40);
  const beforeRaw = search.get("before");
  const before = beforeRaw ? Number(beforeRaw) : undefined;

  try {
    const page = await loadConversationPage(context.supabase, id, {
      limit: Number.isFinite(limit) ? limit : 40,
      before: before !== undefined && Number.isFinite(before) ? before : undefined,
    });
    if (!page.conversation) return json({ error: "That conversation does not exist." }, 404);
    return json(page);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not load that conversation." }, 500);
  }
}

const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => value.title !== undefined || value.archived !== undefined, {
    message: "Send a title, an archived flag, or both.",
  });

/** PATCH — rename and/or archive. Archiving never deletes anything. */
export async function PATCH(request: NextRequest, { params }: Params) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const { id } = await params;
  if (!isUuid(id)) return json({ error: "That conversation id is not valid." }, 400);

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = patchSchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? "That change was not valid." }, 400);
  }

  try {
    if (parsed.data.title !== undefined) {
      const { error } = await context.supabase.rpc("nextvo_zenitsu_rename_conversation", {
        p_id: id,
        p_title: parsed.data.title,
      });
      if (error) throw error;
    }
    if (parsed.data.archived !== undefined) {
      const { error } = await context.supabase.rpc("nextvo_zenitsu_archive_conversation", {
        p_id: id,
        p_archived: parsed.data.archived,
      });
      if (error) throw error;
    }
    return json({ ok: true, id, ...parsed.data });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not update that conversation.";
    return json({ error: message }, /does not exist/i.test(message) ? 404 : 500);
  }
}

/** GET .../export is handled by the sibling route; DELETE is not exposed by design. */
