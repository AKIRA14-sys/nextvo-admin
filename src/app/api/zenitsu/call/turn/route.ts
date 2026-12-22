import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid } from "@/lib/server/zenitsu/history";
import { readFishConfig, speak } from "@/lib/server/voice/fish";
import { MAX_CALL_SECONDS, MAX_TURN_CHARS, voiceForCall } from "@/lib/server/zenitsu/call";
import { CALL_TOOLS, runZenitsuTurn } from "@/lib/server/zenitsu/conversation";
import { detectHangupRequest, HANGUP_GOODBYE } from "@/lib/server/zenitsu/hangup";
import { loadZenitsuSettings } from "@/lib/zenitsu-settings";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { streamAnswerPhase, type StreamAnswerHooks } from "@/lib/server/zenitsu/call-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * One turn of a call: the owner says something, Zenitsu answers, and the answer comes
 * back with audio when a voice is configured.
 *
 * Two things are deliberate and worth naming.
 *
 * **The transcript is not trusted further than it is labelled.** Speech-to-text happens in
 * the browser, because this project has no server-side transcription provider. So the
 * text arrives from the client, exactly like the `history` field that Stage 1 removed
 * from the chat route, and it is stored with `origin = 'browser'`. What it may NOT do is
 * steer the assistant: the database is still the history, so a browser cannot inject
 * prior turns, and the model only ever sees what the server assembled.
 *
 * **Audio is optional and its absence is stated.** If no Fish key or no chosen voice is
 * configured, the turn returns prose plus `voice: { generated: false, reason }`. The call
 * UI shows the text and says audio is unavailable rather than showing a dead speaker
 * icon and letting the owner think the microphone is broken.
 *
 * **Streamed turns speak while the model still generates.** With `stream: true` the
 * response is an NDJSON event flow: `status`, provisional `delta` text, `tool` per tool
 * round, ordered `audio_chunk`s as phrases complete TTS (the model keeps generating
 * while earlier phrases synthesise), `audio_error` once if speech fails, then one
 * authoritative `done` — or `error` — event carrying exactly the fields the JSON shape
 * has always carried. Without `stream` the response is that same payload as one JSON
 * object, byte-for-byte the contract the mobile app and the existing tests depend on.
 */

const bodySchema = z.object({
  sessionId: z.string().uuid(),
  text: z.string().trim().min(1).max(MAX_TURN_CHARS),
  /** Seconds since the call started, for the transcript timeline. */
  atSeconds: z
    .number()
    .finite()
    .min(0)
    .max(24 * 60 * 60)
    .optional(),
  /** Opt into the NDJSON event flow (tool announcements + done/error). */
  stream: z.boolean().optional(),
});

type DonePayload = Record<string, unknown>;
type AnswerResult = { done: DonePayload } | { error: DonePayload; status: number };

export async function POST(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return json({ error: parsed.error.issues[0]?.message ?? "That turn was not valid." }, 400);
  if (!isUuid(parsed.data.sessionId)) return json({ error: "That call id is not valid." }, 400);

  const { sessionId, text, atSeconds } = parsed.data;

  // The session must be live and belong to this admin. Reading it here rather than
  // trusting the client also gives us the cap check.
  const { data: session, error: sessionError } = await context.supabase
    .from("nextvo_call_sessions")
    .select("id,status,started_at,ended_at,conversation_id")
    .eq("id", sessionId)
    .maybeSingle();

  if (sessionError) return json({ error: "Could not read that call." }, 500);
  if (!session) return json({ error: "That call does not exist." }, 404);

  const row = session as {
    status: string;
    started_at: string;
    ended_at: string | null;
    conversation_id: string | null;
  };
  if (row.ended_at) return json({ error: "That call has ended." }, 409);

  const elapsed = (Date.now() - new Date(row.started_at).getTime()) / 1000;
  if (elapsed > MAX_CALL_SECONDS) {
    await context.supabase.rpc("nextvo_call_end", { p_id: sessionId, p_reason: "timeout" });
    return json(
      { error: `This call reached its ${Math.round(MAX_CALL_SECONDS / 60)}-minute limit.`, ended: true },
      409,
    );
  }

  // Record what the owner said, with its honest origin.
  const ownerTurn = await context.supabase.rpc("nextvo_call_add_turn", {
    p_session_id: sessionId,
    p_role: "owner",
    p_content: text,
    p_origin: "browser",
    p_at_seconds: atSeconds ?? null,
  });
  if (ownerTurn.error) return json({ error: ownerTurn.error.message }, 409);

  // Deterministic hangup. An essential control function must not depend on the model
  // parsing a request correctly, so the owner's own words are checked against the
  // hangup phrases BEFORE another AI generation is started. The flow reuses the same
  // secure `nextvo_call_end` RPC as the tool and the red button (admin-scoped and
  // idempotent), records the goodbye while the session is still live, and returns
  // `ended: true` only after the database confirms `ended_at` — never on its word.
  //
  // Guard failures answer as plain JSON in both modes: the client recognises a
  // non-NDJSON response and handles it through the path it has always had.
  if (detectHangupRequest(text)) {
    const serviceClientEarly = getSupabaseAdminClient();
    const earlyWriter = serviceClientEarly ?? context.supabase;
    // Written before nextvo_call_end: the turn RPC refuses new turns on an ended
    // session, by design. Failure to record the goodbye must not keep the call open.
    await earlyWriter.rpc("nextvo_call_add_turn", {
      p_session_id: sessionId,
      p_role: "zenitsu",
      p_content: HANGUP_GOODBYE,
      p_origin: serviceClientEarly ? "server" : "typed",
      p_at_seconds: atSeconds ?? null,
    });

    const endAttempt = await context.supabase.rpc("nextvo_call_end", {
      p_id: sessionId,
      p_reason: "owner",
    });
    if (endAttempt.error) {
      // Honest failure: the session may still be open, so no `ended` claim leaves here.
      return json({ error: `The call could not be ended (${endAttempt.error.message}).` }, 500);
    }
    const confirm = await context.supabase
      .from("nextvo_call_sessions")
      .select("ended_at,ended_reason")
      .eq("id", sessionId)
      .maybeSingle();
    const confirmedRow = confirm.data as { ended_at?: string | null; ended_reason?: string | null } | null;
    if (confirm.error || !confirmedRow?.ended_at) {
      return json({ error: "The hangup was requested but could not be confirmed. Press End call to retry." }, 500);
    }
    return json({
      reply: HANGUP_GOODBYE,
      provider: null,
      dataAvailable: true,
      unavailable: [],
      voice: { generated: false, reason: "The call ended, so no audio was generated." },
      ended: true,
      end_reason: confirmedRow.ended_reason ?? "owner",
      endMessage: "The call has ended.",
    });
  }

  /**
   * The answer phase: model → hangup confirmation → transcript → audio → payload.
   *
   * Shared by both response shapes so a streamed turn and a JSON turn cannot drift
   * apart — the same rule `persistExchange` follows for chat. `onToolRound` fires
   * while tools are actually running; JSON mode simply never passes callbacks.
   *
   * Stream mode adds two options: `skipAudio` (the streaming pipeline synthesises
   * phrase by phrase, so this phase must not speak the whole reply again) and
   * `settings`/`signal` (read once by the stream branch, and the disconnect guard that
   * stops a departed client's turn from being persisted as an answer nobody heard).
   */
  const answerPhase = async (
    hooks?: StreamAnswerHooks,
    opts?: { skipAudio?: boolean; settings?: Awaited<ReturnType<typeof loadZenitsuSettings>>; signal?: AbortSignal },
  ): Promise<AnswerResult> => {
    // The answer comes from the same engine as chat — same tools, same permissions, same
    // memory — because a call is a different channel, not a different assistant. What
    // differs is the permission set: the deliberate CALL_TOOLS list, enforced server-side.
    let answer: {
      text: string;
      provider: string | null;
      model?: string;
      fallbackUsed?: boolean;
      requested?: { provider: string; id: string; used: boolean; reason?: string };
      dataAvailable: boolean;
      unavailable: string[];
      toolResults: Array<{ tool: string; data_available: boolean; refused?: boolean }>;
    };
    try {
      answer = await runZenitsuTurn({
        supabase: context.supabase,
        message: text,
        conversationId: row.conversation_id,
        allowed: CALL_TOOLS,
        // The session this turn runs inside. `end_current_call` ends exactly this one —
        // the id comes from the authenticated request, never from the model's arguments.
        callSessionId: sessionId,
        // Read before the answer so the voice and manner match what the owner configured.
        settings: opts?.settings ?? (await loadZenitsuSettings(context.supabase as never)),
        onToolRound: hooks?.onToolRound,
        onDelta: hooks?.onDelta,
      });
    } catch (error) {
      // A failed answer ends the call rather than leaving a half-open session behind.
      await context.supabase.rpc("nextvo_call_end", { p_id: sessionId, p_reason: "error" });
      return {
        error: { error: error instanceof Error ? error.message.slice(0, 300) : "Zenitsu could not answer." },
        status: 502,
      };
    }

    // The client disconnected mid-generation (or the call was aborted). Nothing after
    // this point may run: no transcript write for an answer nobody will hear, no audio,
    // no done event — the stream is already gone.
    if (opts?.signal?.aborted) {
      return { error: { error: "The client disconnected." }, status: 499 };
    }

    // Did ZENITSU ask to hang up? The only way is the end_current_call tool, which reuses
    // nextvo_call_end against the session the server holds. The response claims an end only
    // after the session row confirms ended_at — never on the tool's word alone.
    const endedRequest = answer.toolResults.some(
      (entry) => entry.tool === "end_current_call" && entry.data_available && !entry.refused,
    );
    if (endedRequest) {
      const confirm = await context.supabase
        .from("nextvo_call_sessions")
        .select("ended_at,ended_reason")
        .eq("id", sessionId)
        .maybeSingle();
      const confirmedRow = confirm.data as { ended_at?: string | null; ended_reason?: string | null } | null;
      if (!confirm.error && confirmedRow?.ended_at) {
        // No transcript write: nextvo_call_add_turn refuses turns on an ended session, by
        // design. And no voice: generating audio for a call that is already over is work
        // the owner will never hear.
        return {
          done: {
            reply: answer.text,
            provider: answer.provider,
            dataAvailable: answer.dataAvailable,
            unavailable: answer.unavailable,
            voice: { generated: false, reason: "The call ended, so no audio was generated." },
            ended: true,
            end_reason: confirmedRow.ended_reason ?? "owner",
            endMessage: "Zenitsu ended the call.",
          },
        };
      }
      // The tool reported success but the session still reads as active: fall through and
      // answer normally rather than claim an end the database does not show.
    }

    // Zenitsu's own answer is recorded with origin 'server', which only a service-role
    // connection may set — an admin session deliberately cannot, so a browser can never
    // claim a transcription it did not produce. If the service client is unavailable the
    // turn is still recorded, but honestly: as browser-origin text the owner is shown.
    const serviceClient = getSupabaseAdminClient();
    const writer = serviceClient ?? context.supabase;
    const serverOrigin = Boolean(serviceClient);

    await writer.rpc("nextvo_call_add_turn", {
      p_session_id: sessionId,
      p_role: "zenitsu",
      p_content: answer.text.slice(0, 8000),
      // Computed here, never accepted from the request body.
      p_origin: serverOrigin ? "server" : "typed",
      p_at_seconds: atSeconds ?? null,
    });

    // Stream mode: audio arrives as ordered phrase chunks from the pipeline; speaking
    // the whole reply here would duplicate every phrase and double every provider call.
    if (opts?.skipAudio) {
      return {
        done: {
          reply: answer.text,
          provider: answer.provider,
          model: answer.model ?? null,
          fallbackUsed: answer.fallbackUsed ?? false,
          requested: answer.requested ?? null,
          dataAvailable: answer.dataAvailable,
          unavailable: answer.unavailable,
        },
      };
    }

    // Audio is generated after the text is safely stored. A TTS failure must not lose the
    // answer, so it degrades to "no audio, here is the text".
    // The owner can set the voice in Settings; the environment remains the fallback so an
    // install configured the old way keeps working without touching the new page.
    const callSettings = await loadZenitsuSettings(writer as never);
    // The third argument is the voice id itself. The second is an environment variable NAME,
    // and passing the id there made the provider look for a variable named after the id —
    // it found nothing, so the call had no voice even with one configured.
    const fish = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU", callSettings.voiceId || voiceForCall());
    let voice: { generated: boolean; audioBase64?: string; contentType?: string; reason?: string } = {
      generated: false,
      // Distinguishes the two setup failures: no key at all, versus a key but no voice id.
      // They need different fixes, and the page now shows whichever it gets.
      reason: process.env.FISH_API_KEY?.trim()
        ? "No Fish voice id is configured. Set one in Zenitsu settings, or FISH_VOICE_ID_ZENITSU."
        : "FISH_API_KEY is not set, so no audio was generated.",
    };

    if (fish?.referenceId) {
      const spoken = await speak({ text: answer.text, config: fish });
      voice = spoken.ok
        ? {
            generated: true,
            audioBase64: Buffer.from(spoken.audio).toString("base64"),
            // The page needs this to build a Blob the element can decode. Without it the
            // browser guesses, and a wrong guess is a silent call with no error anywhere.
            contentType: spoken.contentType,
          }
        : { generated: false, reason: spoken.message };
    }

    return {
      done: {
        reply: answer.text,
        provider: answer.provider,
        model: answer.model ?? null,
        fallbackUsed: answer.fallbackUsed ?? false,
        requested: answer.requested ?? null,
        dataAvailable: answer.dataAvailable,
        unavailable: answer.unavailable,
        voice,
      },
    };
  };

  if (parsed.data.stream) {
    // One AbortController owns the whole turn: the client's disconnect (stream cancel
    // or the request signal) aborts the model request, the phrase TTS queue, and the
    // persistence guard above — an abandoned turn must not keep spending credits.
    const abort = new AbortController();
    const onClientGone = () => abort.abort();
    request.signal?.addEventListener("abort", onClientGone, { once: true });

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (event: unknown) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            // The client hung up mid-turn; the abort below stops the work itself.
            abort.abort();
          }
        };
        const close = () => {
          try {
            controller.close();
          } catch {
            // Already closed by the consumer.
          }
        };
        void (async () => {
          try {
            // Read once: the stream branch needs the voice id for phrase TTS before the
            // first delta arrives, and the answer phase must use the same settings.
            const settings = await loadZenitsuSettings(context.supabase as never);
            // The third argument is the voice id itself (see the JSON path above).
            const fish = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU", settings.voiceId || voiceForCall());
            const speakPhrase = fish?.referenceId
              ? async (phrase: string, signal?: AbortSignal) => {
                  const spoken = await speak({ text: phrase, config: fish, signal });
                  return spoken.ok
                    ? { ok: true as const, audio: spoken.audio, contentType: spoken.contentType }
                    : { ok: false as const, message: spoken.message };
                }
              : null;
            await streamAnswerPhase({
              emit: write,
              runAnswer: (hooks) => answerPhase(hooks, { skipAudio: true, settings, signal: abort.signal }),
              speakPhrase,
              voiceWhenNoAudio: {
                generated: false,
                reason: process.env.FISH_API_KEY?.trim()
                  ? "No Fish voice id is configured. Set one in Zenitsu settings, or FISH_VOICE_ID_ZENITSU."
                  : "FISH_API_KEY is not set, so no audio was generated.",
              },
              signal: abort.signal,
            });
          } catch (error) {
            write({
              type: "error",
              error: error instanceof Error ? error.message.slice(0, 300) : "Zenitsu could not answer.",
              status: 502,
            });
          } finally {
            request.signal?.removeEventListener("abort", onClientGone);
            close();
          }
        })();
      },
      cancel() {
        // Reader gone: stop the model request, the TTS queue and every pending emit.
        abort.abort();
      },
    });
    return new Response(stream, {
      headers: {
        "Cache-Control": "private, no-store, no-transform, max-age=0",
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const result = await answerPhase();
  if ("done" in result) return json(result.done, 200);
  return json(result.error, result.status);
}
