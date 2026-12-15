import { randomUUID } from "node:crypto";
import { z } from "zod";
import { supabaseSink } from "@/lib/server/ai/usage";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { parseMobileBody } from "@/lib/server/mobile/validation";
import { converse } from "@/lib/server/zenitsu/conversation";
import { deriveTitle, isUuid, loadRecentTurns } from "@/lib/server/zenitsu/history";
import { loadMemories, memoryPromptBlock } from "@/lib/server/zenitsu/memory";
import { loadZenitsuSettings } from "@/lib/zenitsu-settings";

/**
 * POST /api/mobile/chat — one Zenitsu chat turn from the Android app.
 *
 * This is the bearer-authenticated twin of `POST /api/zenitsu/chat`: the same `converse`
 * engine, the same CHAT_TOOLS permission set, the same prompt, the same history and
 * memory read from Postgres, the same usage sink and budget. What differs is only how the
 * caller proves who they are — a Supabase access token instead of a cookie.
 *
 * This route exists so the phone never needs a cookie jar and the web route keeps its
 * single authentication model untouched. It is intentionally NOT a streaming endpoint:
 * the app waits for one JSON answer, with the same 60-second ceiling the web route
 * declares.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const bodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversation_id: z.string().uuid().nullish(),
});

function failureStatus(failure: string): number {
  if (failure === "no_provider" || failure === "no_eligible_model") return 503;
  if (failure === "budget_exhausted") return 429;
  return 502;
}

export async function POST(request: Request) {
  const requestId = randomUUID();

  // Same cheap check, same wording as the web route: an unconfigured deployment answers in
  // one line before a session is opened or a body is read.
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
      { "X-Request-ID": requestId },
    );
  }

  // Bearer guard first: 503 unconfigured, 401 no/bad token, 403 non-admin. Only after an
  // administrator is identified does any database work happen, through their own session.
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;
  const headers = { "X-Request-ID": requestId };

  const parsed = await parseMobileBody(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  const { message } = parsed.data;

  let conversationId = parsed.data.conversation_id ?? null;
  if (conversationId && !isUuid(conversationId)) {
    return json({ error: "That conversation id is not valid.", request_id: requestId }, 400, headers);
  }

  if (!conversationId) {
    const created = await context.supabase
      .from("nextvo_zenitsu_conversations")
      .insert({
        admin_id: context.user.id,
        title: deriveTitle(message),
        last_message_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (created.error) {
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
  } else {
    const owned = await context.supabase
      .from("nextvo_zenitsu_conversations")
      .select("id")
      .eq("id", conversationId)
      .eq("admin_id", context.user.id)
      .maybeSingle();
    if (!owned.data) {
      return json({ error: "That conversation does not exist.", request_id: requestId }, 404, headers);
    }
  }

  // History from Postgres, never from the request body: the phone cannot put words into
  // the model's memory of its own prior answers.
  let history: Array<{ role: "user" | "assistant"; content: string }> = [];
  try {
    history = await loadRecentTurns(context.supabase, conversationId);
  } catch {
    // Continue rather than fail: the owner asked a question and should get an answer.
  }

  const memories = await loadMemories(context.supabase);
  const memoryBlock = memoryPromptBlock(memories);
  const settings = await loadZenitsuSettings(context.supabase as never);

  const result = await converse({
    supabase: context.supabase,
    message,
    history,
    memoryBlock,
    settings,
    now: () => new Date(),
    gateway: { sink: supabaseSink(context.supabase as never) },
  });

  // Persist both sides. A failed write must not discard the answer the owner just waited
  // for: the reply is returned either way and the failure is reported alongside it.
  const turns: Array<{ role: "user" | "assistant"; content: string; provider?: string; model?: string }> = [
    { role: "user", content: message },
  ];
  if (result.ok) {
    turns.push({ role: "assistant", content: result.reply, provider: result.provider, model: result.model });
  }
  const insert = await context.supabase.from("nextvo_zenitsu_messages").insert(
    turns.map((turn) => ({
      conversation_id: conversationId,
      role: turn.role,
      content: turn.content,
      provider: turn.provider ?? null,
      model: turn.model ?? null,
    })),
  );
  const stored = !insert.error;
  await context.supabase
    .from("nextvo_zenitsu_conversations")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", conversationId);

  if (!result.ok) {
    console.warn(`[mobile/chat ${requestId}] turn failed: ${result.failure}`);
    return json(
      {
        error: result.message,
        failure: result.failure,
        conversation_id: conversationId,
        stored,
        request_id: requestId,
      },
      failureStatus(result.failure),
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
