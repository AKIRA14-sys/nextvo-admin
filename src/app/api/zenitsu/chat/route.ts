import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { supabaseSink } from "@/lib/server/ai/usage";
import { converse } from "@/lib/server/zenitsu/conversation";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A turn may make several provider calls; the sum of per-attempt timeouts exceeds the
// default function budget, so the route declares its own ceiling.
export const maxDuration = 60;

const maxBodyBytes = 8 * 1024;
const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...noStore, ...headers } });
}

const bodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversation_id: z.string().uuid().nullish(),
  /** Prior turns, oldest first. Capped so a client cannot replay an enormous transcript. */
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) }))
    .max(12)
    .optional(),
});

/**
 * One Zenitsu turn.
 *
 * Admin-only, and admin rights are checked here rather than trusted from the client. The
 * service client is not used: every query runs through the admin's own session, so the
 * database's `nextvo_is_admin()` checks apply to Zenitsu exactly as they apply to a
 * person clicking around the admin.
 */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  const headers = { "X-Request-ID": requestId };

  // Cheapest check first, and deliberately before Supabase is even constructed. An
  // unconfigured deployment should answer in one line without opening a session, reading
  // a body, or leaving an empty conversation row behind every time it is tried. Wording
  // matches the drafting route so one setup mistake has one explanation.
  const anyProvider = ["NVIDIA_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"].some((name) =>
    Boolean(process.env[name]?.trim()),
  );
  if (!anyProvider) {
    return json(
      {
        error:
          "Zenitsu is not configured. Add NVIDIA_API_KEY (or GEMINI_API_KEY / OPENROUTER_API_KEY) to the Admin environment and redeploy.",
        request_id: requestId,
      },
      503,
      headers,
    );
  }

  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured.", request_id: requestId }, 503, headers);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) {
    return json({ error: "Administrator access required.", request_id: requestId }, 403, headers);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes: maxBodyBytes,
      contentType: "application/json",
      contentTypeMessage: "Send a JSON message.",
      invalidJsonMessage: "Provide valid JSON.",
    });
  } catch (error) {
    const status = error instanceof BodyLimitError ? error.status : 400;
    return json(
      { error: error instanceof Error ? error.message : "Invalid request.", request_id: requestId },
      status,
      headers,
    );
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return json({ error: "The message was not valid.", request_id: requestId }, 400, headers);
  const { message, history } = parsed.data;

  // The conversation row is created on the first message and reused afterwards, so the
  // transcript survives a page reload without the client having to manage an id first.
  let conversationId = parsed.data.conversation_id ?? null;
  if (!conversationId) {
    const created = await supabase
      .from("nextvo_zenitsu_conversations")
      .insert({ admin_id: user.id, title: message.slice(0, 80) })
      .select("id")
      .single();
    if (created.error) {
      // The migration may not be applied. Say so plainly rather than failing obscurely.
      return json(
        {
          error: `Zenitsu storage is not ready: ${created.error.message}. Apply supabase/migrations/20261206140000_nextvo_zenitsu_agent.sql.`,
          request_id: requestId,
        },
        503,
        headers,
      );
    }
    conversationId = (created.data as { id: string }).id;
  }

  // The sink writes every attempt to nextvo_ai_usage and reads today's count back, so the
  // daily ceiling survives a cold start instead of resetting with the process.
  const result = await converse({
    supabase,
    message,
    history,
    now: () => new Date(),
    gateway: { sink: supabaseSink(supabase as never) },
  });

  // Persist both sides. A failed write must not discard the answer the owner just waited
  // for, so the reply is returned either way and the failure is reported alongside it.
  let stored = true;
  const stored_turns: Array<{ role: "user" | "assistant"; content: string; provider?: string; model?: string }> = [
    { role: "user", content: message },
  ];
  if (result.ok) {
    stored_turns.push({ role: "assistant", content: result.reply, provider: result.provider, model: result.model });
  }
  const insert = await supabase.from("nextvo_zenitsu_messages").insert(
    stored_turns.map((turn) => ({
      conversation_id: conversationId,
      role: turn.role,
      content: turn.content,
      provider: turn.provider ?? null,
      model: turn.model ?? null,
    })),
  );
  if (insert.error) stored = false;

  await supabase
    .from("nextvo_zenitsu_conversations")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", conversationId);

  if (!result.ok) {
    console.warn(`[zenitsu ${requestId}] turn failed: ${result.failure}`);
    // A missing key is a setup problem, not a server fault. Telling the owner to check
    // their connection would send them looking in the wrong place, so this one gets its
    // own status and its own wording.
    const status = result.failure === "no_provider" ? 503 : 502;
    const setupHint =
      result.failure === "no_provider"
        ? "Add NVIDIA_API_KEY (or GEMINI_API_KEY / OPENROUTER_API_KEY) to the project's environment variables, then redeploy."
        : null;
    // Reachable only if the keys disappear between the guard above and the call, which
    // means the deployment changed underneath a warm function.
    return json(
      {
        error: setupHint ? `${result.message} ${setupHint}` : result.message,
        failure: result.failure,
        tool_results: result.toolResults,
        conversation_id: conversationId,
        request_id: requestId,
      },
      status,
      headers,
    );
  }

  return json(
    {
      reply: result.reply,
      conversation_id: conversationId,
      provider: result.provider,
      model: result.model,
      stored,
      tool_results: result.toolResults.map((tool) => ({
        tool: tool.tool,
        data_available: tool.data_available,
        note: tool.note,
        read_at: tool.read_at,
      })),
      request_id: requestId,
    },
    200,
    headers,
  );
}
