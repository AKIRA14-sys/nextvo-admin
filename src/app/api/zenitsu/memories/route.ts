import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { loadMemories, MEMORY_KINDS, remember, supersedeMemory } from "@/lib/server/zenitsu/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Zenitsu's memory: list, add, correct.
 *
 * Memories are written by the owner, never harvested from model output. A model that can
 * write its own memory can also write its own permissions.
 */

export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  try {
    return json({ memories: await loadMemories(context.supabase, 50) });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not load memory." }, 500);
  }
}

const createSchema = z.object({
  kind: z.enum(MEMORY_KINDS),
  content: z.string().trim().min(3).max(500),
  conversation_id: z.string().uuid().nullish(),
});

export async function POST(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = createSchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? "That memory was not valid." }, 400);
  }

  try {
    const memory = await remember(context.supabase, {
      adminId: context.user.id,
      kind: parsed.data.kind,
      content: parsed.data.content,
      conversationId: parsed.data.conversation_id ?? null,
    });
    return json({ memory }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save that memory.";
    return json({ error: message }, /not set up/i.test(message) ? 503 : 500);
  }
}

const correctSchema = z.object({
  /** The memory being replaced. */
  id: z.string().uuid(),
  kind: z.enum(MEMORY_KINDS),
  content: z.string().trim().min(3).max(500),
});

/**
 * Corrects a memory.
 *
 * The old row is superseded, not edited or deleted, so what was believed before stays
 * answerable.
 */
export async function PUT(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = correctSchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? "That correction was not valid." }, 400);
  }

  try {
    const memory = await supersedeMemory(context.supabase, context.user.id, parsed.data.id, {
      kind: parsed.data.kind,
      content: parsed.data.content,
    });
    return json({ memory });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not correct that memory." }, 500);
  }
}
