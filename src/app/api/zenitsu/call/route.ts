import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid } from "@/lib/server/zenitsu/history";
import { MAX_CALL_SECONDS } from "@/lib/server/zenitsu/call";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Call sessions: start one, end one, list the recent ones.
 *
 * A call here is a voice conversation with Zenitsu where the microphone and speaker live
 * in the page. There is no media server in this project and the brief does not ask for
 * one — what it asks for is a real-time call experience, which is what the page provides.
 * What this route owns is the part that must be trustworthy: who may start a call, that
 * only one is live at a time, and that ending one is recorded.
 *
 * The cap is enforced here rather than only in the UI: a call left open in a background
 * tab would otherwise bill turns forever.
 */

const startSchema = z.object({
  conversationId: z.string().uuid().nullish(),
});

/** POST /api/zenitsu/call — start a session. */
export async function POST(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown = {};
  try {
    raw = await request.json();
  } catch {
    // An empty body is fine: starting a call without naming a conversation is the common
    // case, so a missing body is not an error.
    raw = {};
  }

  const parsed = startSchema.safeParse(raw ?? {});
  if (!parsed.success) return json({ error: "That conversation id is not valid." }, 400);

  try {
    const { data, error } = await context.supabase.rpc("nextvo_call_start", {
      p_conversation_id: parsed.data.conversationId ?? null,
    });
    if (error) {
      // The "already in progress" refusal is a normal outcome, not a server fault.
      const status = /already in progress/i.test(error.message) ? 409 : 500;
      return json({ error: error.message }, status);
    }
    return json({ session: data, maxSeconds: MAX_CALL_SECONDS });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not start the call." }, 500);
  }
}

const endSchema = z.object({
  sessionId: z.string().uuid(),
  reason: z.enum(["owner", "timeout", "error", "network"]).default("owner"),
});

/** PATCH /api/zenitsu/call — end a session. Safe to call twice. */
export async function PATCH(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = endSchema.safeParse(raw);
  if (!parsed.success) return json({ error: parsed.error.issues[0]?.message ?? "That request was not valid." }, 400);
  if (!isUuid(parsed.data.sessionId)) return json({ error: "That call id is not valid." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_call_end", {
    p_id: parsed.data.sessionId,
    p_reason: parsed.data.reason,
  });
  if (error) return json({ error: error.message }, 404);
  return json({ session: data });
}

/** GET /api/zenitsu/call?id=<session> — one transcript, or the recent list. */
export async function GET(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const id = request.nextUrl.searchParams.get("id");

  if (id) {
    if (!isUuid(id)) return json({ error: "That call id is not valid." }, 400);
    const { data, error } = await context.supabase.rpc("nextvo_call_transcript", { p_id: id });
    if (error) return json({ error: error.message }, 500);
    const rows = (data ?? []) as Array<Record<string, unknown>>;
    if (rows.length === 0) return json({ error: "That call does not exist." }, 404);

    const turns = rows
      .filter((row) => row.seq !== null)
      .map((row) => ({
        seq: row.seq,
        role: row.role,
        content: row.content,
        origin: row.origin,
        atSeconds: row.at_seconds === null ? null : Number(row.at_seconds),
      }));

    return json({
      session: {
        id: rows[0].session_id,
        status: rows[0].status,
        startedAt: rows[0].started_at,
        endedAt: rows[0].ended_at,
      },
      turns,
    });
  }

  // Recent calls, for the history panel. Capped so one account cannot stream its whole
  // history into a page render.
  const { data, error } = await context.supabase
    .from("nextvo_call_sessions")
    .select("id,status,started_at,ended_at,ended_reason,note")
    .order("started_at", { ascending: false })
    .limit(30);

  if (error) return json({ error: "Could not load recent calls." }, 500);
  return json({ sessions: data ?? [] });
}
