import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { supabaseSink } from "@/lib/server/ai/usage";
import { loadZenitsuSettings } from "@/lib/zenitsu-settings";
import { converse } from "@/lib/server/zenitsu/conversation";
import { deriveTitle, isUuid, loadRecentTurns } from "@/lib/server/zenitsu/history";
import { loadMemories, memoryPromptBlock } from "@/lib/server/zenitsu/memory";
import {
  chatTurnDecision,
  isMissingKeyColumn,
  isUniqueViolation,
  type StoredChatReply,
} from "@/lib/server/zenitsu/chat-idempotency";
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
  /**
   * Opt-in streaming. When true the response is an NDJSON event flow instead of one
   * JSON object; nothing else about the turn changes — same prompt, same tools, same
   * persistence, same rules. The client treats the final event as authoritative.
   */
  stream: z.boolean().optional(),
  /**
   * NOTE: there is deliberately no `history` field.
   *
   * The previous version accepted the transcript from the browser, which is why Zenitsu
   * forgot everything on reload: the page held the turns in React state and posted them
   * back. History now comes from the database, keyed by conversation_id and scoped to the
   * signed-in admin. Ignoring a client-supplied transcript also means the browser cannot
   * put words into the model's memory of its own prior answers.
   */
  /**
   * Client-generated uuid for THIS logical send, reused verbatim when the screen
   * retries a failed request — the server half of "a retry must not duplicate the
   * message". Optional so older callers keep working; the admin chat always sends one.
   */
  client_message_id: z.string().uuid().optional(),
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
  const { message } = parsed.data;

  // The conversation row is created on the first message and reused afterwards, so the
  // transcript survives a page reload without the client having to manage an id first.
  let conversationId = parsed.data.conversation_id ?? null;
  if (conversationId && !isUuid(conversationId)) {
    return json({ error: "That conversation id is not valid.", request_id: requestId }, 400, headers);
  }

  // Keyed retry handling — BEFORE any history, memory or model work, so a retry that
  // already reached the server costs nothing. Three outcomes: a stored answer is
  // replayed verbatim (no second model call); a stored question with no answer means
  // the first attempt failed or is still running, so we wait briefly for it and then
  // take over the answer without re-inserting the question; no stored question means
  // a normal first send. When the key column itself is missing (migration not
  // applied) every keyed path degrades to today's behaviour instead of failing.
  const clientMessageId = parsed.data.client_message_id ?? null;
  let keyAvailable = true;
  let userAlreadyStored = false;

  if (clientMessageId) {
    const { data: claimedRow, error: claimError } = await supabase
      .from("nextvo_zenitsu_messages")
      .select("id, conversation_id, role")
      .eq("client_message_id", clientMessageId)
      .eq("role", "user")
      .limit(1)
      .maybeSingle();

    if (claimError && isMissingKeyColumn(claimError)) {
      keyAvailable = false;
      console.warn(
        `[zenitsu ${requestId}] idempotency unavailable: apply supabase/migrations/20261218000000_nextvo_zenitsu_chat_idempotency.sql (${claimError.message}).`,
      );
    } else if (claimError) {
      return json({ error: "Could not check this message for a retry.", request_id: requestId }, 500, headers);
    } else if (claimedRow) {
      const claimed = claimedRow as { id: number; conversation_id: string };
      // The key is searched across the admin's conversations (RLS-scoped) because the
      // one send that most needs deduplication is the first of a new chat whose
      // response — and therefore the new conversation id — was lost in transit.
      conversationId = claimed.conversation_id;
      const storedReply = await waitStoredReply(supabase, conversationId, claimed.id);
      const decision = chatTurnDecision({ id: claimed.id, conversation_id: claimed.conversation_id }, storedReply);
      if (decision.kind === "replay") {
        return replayResponse({
          requestId,
          headers,
          conversationId,
          reply: decision.reply,
          stream: parsed.data.stream === true,
        });
      }
      userAlreadyStored = true;
    }
  }

  if (!conversationId) {
    const created = await supabase
      .from("nextvo_zenitsu_conversations")
      .insert({ admin_id: user.id, title: deriveTitle(message), last_message_at: new Date().toISOString() })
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
  } else {
    // Continuing an existing conversation. Verify ownership before doing any work: a
    // guessed id must not let one admin append to another's transcript. RLS already
    // enforces this on the insert below, but failing here gives a clear 404 instead of a
    // confusing write error after a provider call has already been paid for.
    const owned = await supabase
      .from("nextvo_zenitsu_conversations")
      .select("id")
      .eq("id", conversationId)
      .eq("admin_id", user.id)
      .maybeSingle();
    if (!owned.data) {
      return json({ error: "That conversation does not exist.", request_id: requestId }, 404, headers);
    }
  }

  // History comes from Postgres, not from the request body. This is the fix.
  let history: Array<{ role: "user" | "assistant"; content: string }> = [];
  try {
    history = await loadRecentTurns(supabase, conversationId);
  } catch (error) {
    // Continue rather than fail: the owner asked a question and should get an answer.
    // The reply will simply lack conversational context, which is far better than a 500.
    console.warn(`[zenitsu ${requestId}] history unavailable: ${error instanceof Error ? error.message : error}`);
  }

  // Only the *current* conversation's messages go into the prompt. Memories are the
  // mechanism for carrying anything across conversations.
  const memories = await loadMemories(supabase);
  const memoryBlock = memoryPromptBlock(memories);

  // The sink writes every attempt to nextvo_ai_usage and reads today's count back, so the
  // daily ceiling survives a cold start instead of resetting with the process.
  // Owner-configured prompt additions, temperature and reply budget. Read server-side so
  // the browser cannot influence the prompt, and read fresh each turn so a settings change
  // takes effect on the next message without a redeploy.
  const zenitsuSettings = await loadZenitsuSettings(supabase as never);

  // Claim the key before the model runs: from here the question is stored, so a retry
  // arriving mid-generation finds it and waits for the answer instead of buying a
  // second one. A unique violation means a concurrent attempt already claimed this
  // key (take the answer path without re-inserting); any other insert failure falls
  // back to the old behaviour — answer now, persist at the end, `stored` reports it.
  if (clientMessageId && keyAvailable && !userAlreadyStored) {
    const { error: claimInsertError } = await supabase.from("nextvo_zenitsu_messages").insert({
      conversation_id: conversationId,
      role: "user",
      content: message,
      client_message_id: clientMessageId,
    });
    if (!claimInsertError) {
      userAlreadyStored = true;
    } else if (isUniqueViolation(claimInsertError)) {
      userAlreadyStored = true;
      const { data: raced } = await supabase
        .from("nextvo_zenitsu_messages")
        .select("id")
        .eq("conversation_id", conversationId)
        .eq("client_message_id", clientMessageId)
        .eq("role", "user")
        .limit(1)
        .maybeSingle();
      const racedId = (raced as { id: number } | null)?.id;
      if (racedId !== undefined) {
        const racedReply = await waitStoredReply(supabase, conversationId, racedId);
        if (racedReply) {
          return replayResponse({
            requestId,
            headers,
            conversationId,
            reply: racedReply,
            stream: parsed.data.stream === true,
          });
        }
      }
    } else {
      console.warn(`[zenitsu ${requestId}] turn claim failed: ${claimInsertError.message}`);
    }
  }

  // Streaming branch: the same turn, delivered as it happens. Everything above this
  // line (auth, ownership, history, memories, settings) is shared with the JSON path
  // below, and everything below the stream (persistence, failure wording) is shared
  // through `persistExchange`.
  if (parsed.data.stream === true) {
    const stream = buildTurnStream({
      requestId,
      supabase,
      conversationId,
      message,
      history,
      memoryBlock,
      settings: zenitsuSettings,
      userStored: userAlreadyStored,
      clientMessageId: keyAvailable ? clientMessageId : null,
    });
    return new Response(stream, {
      headers: {
        ...headers,
        ...noStore,
        "Content-Type": "application/x-ndjson; charset=utf-8",
        // A proxy must not buffer the stream; the whole point is the first token.
        "X-Accel-Buffering": "no",
      },
    });
  }

  const result = await converse({
    supabase,
    message,
    history,
    memoryBlock,
    settings: zenitsuSettings,
    now: () => new Date(),
    gateway: { sink: supabaseSink(supabase as never) },
  });

  // Persist both sides (the question unless the keyed claim already stored it). A
  // failed write must not discard the answer the owner just waited for, so the reply
  // is returned either way and the failure is reported alongside it.
  const stored = await persistExchange(supabase, conversationId, message, result, {
    userStored: userAlreadyStored,
    clientMessageId: keyAvailable ? clientMessageId : null,
  });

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
      fallbackUsed: result.fallbackUsed ?? false,
      requested: result.requested ?? null,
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

type ServerSupabase = NonNullable<Awaited<ReturnType<typeof getSupabaseServerClient>>>;

/**
 * Writes the exchange to the transcript: always the owner's message, the reply only
 * when there is one. Used by both response shapes so a streamed turn and a JSON turn
 * land in history in exactly the same way — a second copy of this logic is how the two
 * paths would quietly diverge.
 *
 * Returns false when the write failed. The answer is never discarded over a storage
 * failure: the caller reports `stored: false` and the owner still gets the reply.
 */
/**
 * Waits for the first attempt's answer to land after its question was found stored.
 *
 * A retry that arrives while the original request is still generating must replay
 * that answer rather than pay for a second one, so this polls briefly. It returns
 * null when the original died (nothing stored) or stored a failed reply (no provider
 * — never replayed as an answer); the caller then answers without re-inserting the
 * question. `chatTurnDecision` owns that rule; this function only fetches.
 */
async function waitStoredReply(
  supabase: ServerSupabase,
  conversationId: string,
  afterMessageId: number,
  attempts = 6,
  delayMs = 750,
): Promise<StoredChatReply | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { data } = await supabase
      .from("nextvo_zenitsu_messages")
      .select("content, provider, model")
      .eq("conversation_id", conversationId)
      .eq("role", "assistant")
      .gt("id", afterMessageId)
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (data) {
      const row = data as StoredChatReply;
      return row.provider ? row : null;
    }
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

/**
 * The replay response: the stored answer, in whichever shape the request asked for.
 *
 * The NDJSON form emits a single `done` event — `done` is authoritative on the
 * client (whatever was streamed is replaced by it), so one event is a complete
 * answer and no deltas are needed. `replayed: true` marks both shapes so nothing
 * can mistake a stored answer for a fresh model call.
 */
function replayResponse(args: {
  requestId: string;
  headers: Record<string, string>;
  conversationId: string;
  reply: StoredChatReply;
  stream: boolean;
}): Response {
  const payload = {
    reply: args.reply.content,
    conversation_id: args.conversationId,
    provider: args.reply.provider,
    model: args.reply.model,
    fallbackUsed: false,
    requested: null,
    stored: true,
    tool_results: [],
    replayed: true,
    request_id: args.requestId,
  };

  if (!args.stream) return json(payload, 200, args.headers);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Inlined rather than spread from `payload` on purpose: the fields must sit
      // after `type: "done"` in the source so the reporting contract test can slice
      // this event exactly like the live one. Keep both shapes in step — the test
      // asserts the fields on each.
      const event = {
        type: "done",
        reply: args.reply.content,
        conversation_id: args.conversationId,
        provider: args.reply.provider,
        model: args.reply.model,
        fallbackUsed: false,
        requested: null,
        stored: true,
        tool_results: [],
        replayed: true,
        request_id: args.requestId,
      };
      controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      ...args.headers,
      ...noStore,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
  });
}

async function persistExchange(
  supabase: ServerSupabase,
  conversationId: string,
  message: string,
  result: Awaited<ReturnType<typeof converse>>,
  options?: { userStored?: boolean; clientMessageId?: string | null },
): Promise<boolean> {
  const stored_turns: Array<{ role: "user" | "assistant"; content: string; provider?: string; model?: string }> = [];
  // The keyed path claims the question before the model runs; when it already did,
  // only the reply lands here. Unkeyed sends keep the original behaviour exactly.
  if (!options?.userStored) {
    stored_turns.push({ role: "user", content: message });
  }
  if (result.ok) {
    stored_turns.push({ role: "assistant", content: result.reply, provider: result.provider, model: result.model });
  }

  let insert: { error: { message: string } | null } | null = null;
  if (stored_turns.length > 0) {
    insert = await supabase.from("nextvo_zenitsu_messages").insert(
      stored_turns.map((turn) => ({
        conversation_id: conversationId,
        role: turn.role,
        content: turn.content,
        provider: turn.provider ?? null,
        model: turn.model ?? null,
        ...(turn.role === "user" && options?.clientMessageId ? { client_message_id: options.clientMessageId } : {}),
      })),
    );
  }

  await supabase
    .from("nextvo_zenitsu_conversations")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", conversationId);

  // No rows to write (the claim stored the question and the turn failed) counts as
  // stored: the question — which is what `stored` has always promised — is on disk.
  return insert ? !insert.error : true;
}

/**
 * Runs one turn and emits it as NDJSON events.
 *
 *   {"type":"delta","text":...}   provisional text of the round being generated
 *   {"type":"tool","tools":[...]} that round was a tool call — drop the provisional text
 *   {"type":"done",...}           authoritative reply; the same object the JSON path returns
 *   {"type":"error",...}          the turn failed; nothing was stored beyond the question
 *
 * Deltas are provisional on purpose: a round that turns out to be a tool call is JSON,
 * not prose, and the client replaces whatever it buffered with `done.reply` anyway — so
 * a retried provider attempt can never appear twice in the transcript it renders.
 */
function buildTurnStream(args: {
  requestId: string;
  supabase: ServerSupabase;
  conversationId: string;
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  memoryBlock: string;
  settings: Awaited<ReturnType<typeof loadZenitsuSettings>>;
  /** The keyed claim already stored the question; only the reply lands below. */
  userStored: boolean;
  clientMessageId: string | null;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The client hung up mid-stream; the turn still finishes and persists.
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed by the consumer.
        }
      };

      void (async () => {
        try {
          const result = await converse({
            supabase: args.supabase,
            message: args.message,
            history: args.history,
            memoryBlock: args.memoryBlock,
            settings: args.settings,
            now: () => new Date(),
            gateway: { sink: supabaseSink(args.supabase as never) },
            onDelta: (text) => emit({ type: "delta", text }),
            onToolRound: (tools) => emit({ type: "tool", tools }),
          });

          const stored = await persistExchange(args.supabase, args.conversationId, args.message, result, {
            userStored: args.userStored,
            clientMessageId: args.clientMessageId,
          });

          if (!result.ok) {
            emit({
              type: "error",
              error: result.message,
              failure: result.failure,
              tool_results: result.toolResults,
              conversation_id: args.conversationId,
              stored,
              request_id: args.requestId,
            });
            return;
          }

          emit({
            type: "done",
            reply: result.reply,
            conversation_id: args.conversationId,
            provider: result.provider,
            model: result.model,
            fallbackUsed: result.fallbackUsed ?? false,
            requested: result.requested ?? null,
            stored,
            tool_results: result.toolResults.map((tool) => ({
              tool: tool.tool,
              data_available: tool.data_available,
              note: tool.note,
              read_at: tool.read_at,
            })),
            request_id: args.requestId,
          });
        } catch (error) {
          emit({
            type: "error",
            error: error instanceof Error ? error.message : "Something went wrong while answering.",
            conversation_id: args.conversationId,
            request_id: args.requestId,
          });
        } finally {
          close();
        }
      })();
    },
    cancel() {
      closed = true;
    },
  });
}
