import { z } from "zod";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isCallId, parseMobileBody } from "@/lib/server/mobile/validation";
import { MAX_CALL_SECONDS } from "@/lib/server/zenitsu/call";

/**
 * Outgoing calls from the Android client: start one, end one.
 *
 * The same rules as the web call route, enforced in Postgres: one live call per admin,
 * and a session is recorded as `transport = 'mobile', direction = 'outgoing'` so history
 * can tell a phone call from a browser call. The cap is checked here and in the turn
 * route, because a call left open in a backgrounded app would otherwise bill turns.
 *
 * Everything runs with the caller's own token, so `auth.uid()` is the owner and RLS
 * applies; there is no service-role client in this route.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const startSchema = z.object({
  conversationId: z.string().uuid().nullish(),
});

type SessionRow = {
  id: string;
  status: string;
  direction: string;
  transport: string;
  started_at: string;
  ended_at: string | null;
  ended_reason: string | null;
  conversation_id: string | null;
};

function sessionView(row: SessionRow) {
  return {
    id: row.id,
    status: row.status,
    direction: row.direction,
    transport: row.transport,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endedReason: row.ended_reason,
    conversationId: row.conversation_id,
  };
}

/** POST — start an outgoing call to Zenitsu. */
export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  // An empty body is the common case; a body that is present must still be valid JSON.
  let raw: unknown = {};
  const text = await request.text().catch(() => "");
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      return json({ error: "Provide valid JSON." }, 400);
    }
  }

  const parsed = startSchema.safeParse(raw ?? {});
  if (!parsed.success) return json({ error: "That conversation id is not valid." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_call_start_mobile", {
    p_conversation_id: parsed.data.conversationId ?? null,
  });
  if (error) {
    const status = /already in progress/i.test(error.message) ? 409 : 500;
    console.error("[mobile/calls] start failed", { code: error.code });
    return json({ error: error.message }, status);
  }

  const row = (Array.isArray(data) ? data[0] : data) as SessionRow | null;
  if (!row) return json({ error: "The call could not be started." }, 500);

  return json({ session: sessionView(row), maxSeconds: MAX_CALL_SECONDS });
}

const endSchema = z.object({
  sessionId: z.string().uuid(),
  reason: z.enum(["owner", "timeout", "error", "network"]).default("owner"),
});

/** PATCH — end a call. Safe to call twice; the first reason is kept. */
export async function PATCH(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const parsed = await parseMobileBody(request, endSchema);
  if (!parsed.ok) return parsed.response;
  if (!isCallId(parsed.data.sessionId)) return json({ error: "That call id is not valid." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_call_end", {
    p_id: parsed.data.sessionId,
    p_reason: parsed.data.reason,
  });
  if (error) {
    const status = /does not exist/i.test(error.message) ? 404 : 500;
    return json({ error: error.message }, status);
  }

  const row = (Array.isArray(data) ? data[0] : data) as SessionRow | null;
  return json({ session: row ? sessionView(row) : null });
}
