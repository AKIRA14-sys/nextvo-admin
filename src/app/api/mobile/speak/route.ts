import { z } from "zod";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { parseMobileBody } from "@/lib/server/mobile/validation";
import { MAX_TTS_CHARS, readFishConfig, speak } from "@/lib/server/voice/fish";
import { loadZenitsuSettings } from "@/lib/zenitsu-settings";

/**
 * POST /api/mobile/speak — read one chat reply aloud with the server's Fish voice.
 *
 * Optional: the app can speak with Android's own TextToSpeech and ignore this route
 * entirely. When it is used, the audio comes back as base64 JSON because the APK's HTTP
 * client is simpler with one response shape. The text is capped at the same length the
 * provider adapter enforces; a failure is a stated reason, never an empty 200, and the
 * written reply that was already shown is never lost.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const bodySchema = z.object({
  text: z.string().trim().min(1).max(MAX_TTS_CHARS),
  surface: z.enum(["chat", "call"]).optional(),
});

export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const parsed = await parseMobileBody(request, bodySchema);
  if (!parsed.ok) return parsed.response;

  let voiceId: string | null = null;
  if (parsed.data.surface === "call") {
    const callSettings = await loadZenitsuSettings(context.supabase as never);
    voiceId = callSettings.voiceId || null;
  }

  const config = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU", voiceId);
  const result = await speak({ text: parsed.data.text, config });

  if (!result.ok) {
    const status = result.failure === "not_configured" || result.failure === "unknown_model" ? 503 : 502;
    return json({ error: result.message, failure: result.failure }, status);
  }

  return json({
    audioBase64: Buffer.from(result.audio).toString("base64"),
    contentType: result.contentType,
    model: result.model,
  });
}
