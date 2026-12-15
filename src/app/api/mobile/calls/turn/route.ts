import type { NextRequest } from "next/server";
import { z } from "zod";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isCallId, parseMobileBody } from "@/lib/server/mobile/validation";
import { readFishConfig, speak } from "@/lib/server/voice/fish";
import { MAX_CALL_SECONDS, MAX_TURN_CHARS, voiceForCall } from "@/lib/server/zenitsu/call";
import { CALL_TOOLS, runZenitsuTurn } from "@/lib/server/zenitsu/conversation";
import { loadZenitsuSettings } from "@/lib/zenitsu-settings";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * One spoken turn of a call from the Android client.
 *
 * This is the same engine as the web call turn — same prompt, same tools (CALL_TOOLS),
 * same permissions, same memory — because a call from a phone is a different channel,
 * not a different assistant. What differs is only the transport:
 *
 * **Speech-to-text happens on the device.** Android's own recogniser turns the owner's
 * speech into text before anything is sent here, so the text arrives from the client and
 * is stored with `origin = 'device'` — the same trust level as the browser's `'browser'`
 * origin, and labelled so nobody can mistake it for a verified transcription. Typed
 * input is stored as `'typed'`. The origin is computed from a `source` field restricted
 * to those two values, never taken verbatim; Zenitsu's own answer is stored as
 * `'server'` only when the service-role client actually wrote it.
 *
 * **Audio is optional and its absence is stated.** The reply is always text; when Fish
 * Audio is configured the reply also comes back as base64 MP3. A TTS failure degrades to
 * "no audio, here is the text" rather than losing the reply.
 */

const bodySchema = z.object({
  sessionId: z.string().uuid(),
  text: z.string().trim().min(1).max(MAX_TURN_CHARS),
  /** Where the text came from: the phone's recogniser, or the keyboard. Never 'server'. */
  source: z.enum(["device", "typed"]).default("device"),
  atSeconds: z
    .number()
    .finite()
    .min(0)
    .max(24 * 60 * 60)
    .optional(),
});

export async function POST(request: NextRequest) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const parsed = await parseMobileBody(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  if (!isCallId(parsed.data.sessionId)) return json({ error: "That call id is not valid." }, 400);

  const { sessionId, text, source, atSeconds } = parsed.data;

  // The session must be live and belong to this admin. Reading it here also gives the cap.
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

  // Record what the owner said, with its honest origin. The value is one of two literals
  // chosen by the schema above — never the client's string as given.
  const origin = source === "device" ? "device" : "typed";
  const ownerTurn = await context.supabase.rpc("nextvo_call_add_turn", {
    p_session_id: sessionId,
    p_role: "owner",
    p_content: text,
    p_origin: origin,
    p_at_seconds: atSeconds ?? null,
  });
  if (ownerTurn.error) return json({ error: ownerTurn.error.message }, 409);

  let answer: {
    text: string;
    provider: string | null;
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
      // The session this turn runs inside; end_current_call ends exactly this one.
      callSessionId: sessionId,
      settings: await loadZenitsuSettings(context.supabase as never),
    });
  } catch (error) {
    await context.supabase.rpc("nextvo_call_end", { p_id: sessionId, p_reason: "error" });
    return json({ error: error instanceof Error ? error.message.slice(0, 300) : "Zenitsu could not answer." }, 502);
  }

  // Did ZENITSU ask to hang up? Only claims an end the session row confirms.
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
  }

  // Store Zenitsu's answer. It is recorded with origin 'server' only when the service-role
  // client wrote it; otherwise it is honestly recorded as typed text on the owner's session.
  const serviceClient = getSupabaseAdminClient();
  const writer = serviceClient ?? context.supabase;
  const serverOrigin = Boolean(serviceClient);

  await writer.rpc("nextvo_call_add_turn", {
    p_session_id: sessionId,
    p_role: "zenitsu",
    p_content: answer.text.slice(0, 8000),
    p_origin: serverOrigin ? "server" : "typed",
    p_at_seconds: atSeconds ?? null,
  });

  // Audio after the text is safely stored; a TTS failure must not lose the answer.
  const callSettings = await loadZenitsuSettings(writer as never);
  const fish = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU", callSettings.voiceId || voiceForCall());
  let voice: { generated: boolean; audioBase64?: string; contentType?: string; reason?: string } = {
    generated: false,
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
          contentType: spoken.contentType,
        }
      : { generated: false, reason: spoken.message };
  }

  return json({
    reply: answer.text,
    provider: answer.provider,
    dataAvailable: answer.dataAvailable,
    unavailable: answer.unavailable,
    voice,
    // The transcript turn just written, so the app can show the sequence number it has.
    origin,
  });
}
