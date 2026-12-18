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
      settings: await loadZenitsuSettings(context.supabase as never),
    });
  } catch (error) {
    // A failed answer ends the call rather than leaving a half-open session behind.
    await context.supabase.rpc("nextvo_call_end", { p_id: sessionId, p_reason: "error" });
    return json({ error: error instanceof Error ? error.message.slice(0, 300) : "Zenitsu could not answer." }, 502);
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
      return json({
        reply: answer.text,
        provider: answer.provider,
        dataAvailable: answer.dataAvailable,
        unavailable: answer.unavailable,
        voice: { generated: false, reason: "The call ended, so no audio was generated." },
        ended: true,
        end_reason: confirmedRow.ended_reason ?? "owner",
        endMessage: "Zenitsu ended the call.",
      });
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

  return json({
    reply: answer.text,
    provider: answer.provider,
    model: answer.model ?? null,
    fallbackUsed: answer.fallbackUsed ?? false,
    requested: answer.requested ?? null,
    dataAvailable: answer.dataAvailable,
    unavailable: answer.unavailable,
    voice,
  });
}
