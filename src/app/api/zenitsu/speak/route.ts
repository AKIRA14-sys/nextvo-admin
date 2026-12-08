import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { MAX_TTS_CHARS, readFishConfig, speak } from "@/lib/server/voice/fish";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Reads one Zenitsu reply aloud.
 *
 * Admin-only, like every other Zenitsu endpoint. The text is capped at the same length
 * the provider adapter enforces, so an oversized reply is refused here with a clear
 * message rather than travelling to the provider first.
 *
 * Returns audio bytes on success. On failure it returns JSON with a reason, because the
 * caller must be able to show "no audio" without losing the reply that was already
 * written.
 */

const maxBodyBytes = 8 * 1024;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store, max-age=0" } });
}

const bodySchema = z.object({
  text: z.string().trim().min(1).max(MAX_TTS_CHARS),
});

export async function POST(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ error: "Administrator access required." }, 403);

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes: maxBodyBytes,
      contentType: "application/json",
      contentTypeMessage: "Send JSON.",
      invalidJsonMessage: "Provide valid JSON.",
    });
  } catch (error) {
    const status = error instanceof BodyLimitError ? error.status : 400;
    return json({ error: error instanceof Error ? error.message : "Invalid request." }, status);
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return json({ error: `Text must be 1 to ${MAX_TTS_CHARS} characters.` }, 400);

  const config = readFishConfig(process.env, "FISH_VOICE_ID_ZENITSU");
  const result = await speak({ text: parsed.data.text, config });

  if (!result.ok) {
    // 503 for setup problems, 502 for the provider. Never 200 with an empty body.
    const status = result.failure === "not_configured" || result.failure === "unknown_model" ? 503 : 502;
    return json({ error: result.message, failure: result.failure }, status);
  }

  return new NextResponse(new Uint8Array(result.audio), {
    status: 200,
    headers: {
      "Content-Type": result.contentType,
      // Audio for a specific reply must not be cached by an intermediary.
      "Cache-Control": "private, no-store, max-age=0",
      "X-Voice-Model": result.model,
    },
  });
}
