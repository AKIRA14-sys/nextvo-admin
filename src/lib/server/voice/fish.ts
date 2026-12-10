import { z } from "zod";

/**
 * Fish Audio text-to-speech.
 *
 * This is an HTTP adapter, not a second AI engine: it takes text the gateway already
 * produced and returns audio. It never decides what to say.
 *
 * Three things about the provider drove the shape of this file:
 *
 * 1. The `model` header silently falls back to a paid model when it is missing or
 *    unrecognised. "Unrecognised" includes any typo and any future rename. Since the rule
 *    is that nothing may quietly move onto a paid path, the model id is validated against
 *    an allow-list of known free ids before the request is sent, and an unknown id is
 *    refused rather than tried.
 *
 * 2. The free tier is a property of the model id, not of the account. `s2.1-pro-free` and
 *    `s3-pro-free` are the free variants; passing `s2.1-pro` bills.
 *
 * 3. Errors come back as JSON `{status, message, reason}`, but success is raw audio
 *    bytes. A non-OK response is therefore parsed as JSON and a 200 is not parsed at all.
 */

export const FISH_TTS_URL = "https://api.fish.audio/v1/tts";

/**
 * Model ids whose free tier is verified. Anything else is refused.
 *
 * The brief specified `s2.1-pro-free`. `s3-pro-free` is also listed in the provider's
 * documentation as the free developer tier of the newer model. Both are free variants;
 * neither is a paid id, and a paid id can never be reached through this list.
 */
export const FREE_FISH_MODELS = ["s2.1-pro-free", "s3-pro-free"] as const;
export type FishModel = (typeof FREE_FISH_MODELS)[number];

export const DEFAULT_FISH_MODEL: FishModel = "s2.1-pro-free";

/** Fish Audio's per-request text ceiling is not published; this is our own guard. */
export const MAX_TTS_CHARS = 1500;

export type FishConfig = {
  apiKey: string;
  /** Voice model id. Never invented: unset means the caller must supply one. */
  referenceId: string | null;
  model: FishModel;
};

const errorSchema = z.object({
  status: z.number().optional(),
  message: z.string().optional(),
  reason: z.string().optional(),
});

/**
 * Describes a key's *shape* without revealing it.
 *
 * Enough to answer the question a rejected 401 actually raises — is this even a plausible
 * Fish Audio key, or is it a placeholder, an empty string, or something pasted from the
 * wrong service? Never the key, never a stable hash of it.
 */
export function describeKeyShape(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "empty";
  const where = apiKey !== trimmed ? " (had surrounding whitespace)" : "";
  return `${trimmed.length} characters, starts "${trimmed.slice(0, 3)}…"${where}`;
}

export type FishFailure = {
  ok: false;
  /**
   * `not_configured` and `unknown_model` are setup mistakes and must not be retried;
   * `rejected` is the provider refusing the request; `provider_error` is transient.
   */
  failure: "not_configured" | "unknown_model" | "rejected" | "provider_error" | "timeout";
  message: string;
  status?: number;
};

export type FishSuccess = {
  ok: true;
  audio: Uint8Array;
  contentType: string;
  model: FishModel;
};

export type FishResult = FishSuccess | FishFailure;

/**
 * Reads configuration without inventing anything.
 *
 * A missing key or a missing voice id returns a stated reason rather than a default,
 * because a made-up `reference_id` would produce a briefing read aloud in an arbitrary
 * stranger's voice.
 */
export function readFishConfig(
  env: NodeJS.ProcessEnv = process.env,
  voiceKey = "FISH_VOICE_ID_ZENITSU",
): FishConfig | null {
  const apiKey = env.FISH_API_KEY?.trim();
  if (!apiKey) return null;

  const rawModel = env.FISH_TTS_MODEL?.trim();
  const model = isFreeFishModel(rawModel) ? rawModel : DEFAULT_FISH_MODEL;

  const referenceId = env[voiceKey]?.trim() || null;
  return { apiKey, referenceId, model };
}

export function isFreeFishModel(value: string | undefined | null): value is FishModel {
  return typeof value === "string" && (FREE_FISH_MODELS as readonly string[]).includes(value);
}

export type SpeakOptions = {
  text: string;
  config?: FishConfig | null;
  /** Overrides the configured voice. Still required to be non-empty. */
  referenceId?: string | null;
  format?: "mp3" | "wav" | "opus";
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/**
 * Synthesises speech.
 *
 * Never throws: every failure is reported in the return value, because a caller that
 * has already produced a briefing must still be able to deliver the text when the audio
 * fails.
 */
export async function speak(options: SpeakOptions): Promise<FishResult> {
  const config = options.config === undefined ? readFishConfig() : options.config;
  if (!config) {
    return { ok: false, failure: "not_configured", message: "FISH_API_KEY is not set, so no audio was generated." };
  }

  // Checked again even though readFishConfig filters: a caller may construct a config.
  if (!isFreeFishModel(config.model)) {
    return {
      ok: false,
      failure: "unknown_model",
      message: `"${config.model}" is not a verified free Fish Audio model. Refusing to send it, because an unknown id silently falls back to a paid model.`,
    };
  }

  const referenceId = (options.referenceId ?? config.referenceId ?? "").trim();
  if (!referenceId) {
    return {
      ok: false,
      failure: "not_configured",
      message:
        "No voice id is configured. Set FISH_VOICE_ID_ZENITSU to a voice you have chosen; none is assumed, because a wrong id speaks in an arbitrary voice.",
    };
  }

  const text = options.text.trim();
  if (!text) return { ok: false, failure: "rejected", message: "There was no text to speak." };
  if (text.length > MAX_TTS_CHARS) {
    return {
      ok: false,
      failure: "rejected",
      message: `That text is ${text.length} characters; the limit is ${MAX_TTS_CHARS}. Split it into shorter parts.`,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 45_000);
  const startedAt = Date.now();

  try {
    const response = await (options.fetchImpl ?? fetch)(FISH_TTS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        // Explicit, never omitted: the default is a paid model.
        model: config.model,
      },
      body: JSON.stringify({
        text,
        reference_id: referenceId,
        format: options.format ?? "mp3",
        // MP3 at 44.1kHz mono; the provider's defaults, stated rather than assumed.
        mp3_bitrate: 128,
        sample_rate: 44100,
        // Rewrites ₦ and figures as spoken words, which is what makes a revenue figure
        // intelligible aloud rather than a run of digits.
        normalize: true,
        latency: "normal",
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // The body is JSON on failure. Never log it wholesale: it can echo the request.
      let detail = "";
      try {
        const parsed = errorSchema.safeParse(await response.json());
        if (parsed.success) detail = parsed.data.message || parsed.data.reason || "";
      } catch {
        detail = "";
      }
      const retryable = response.status >= 500 || response.status === 429;

      // A 401 is a credential problem, and the bare message cannot tell the three likely
      // causes apart: a mistyped key, a revoked key, or a key from a different Fish Audio
      // account than the one the voice id belongs to. Each needs a different fix, and
      // guessing wrong costs an hour. The key itself is never included — only its shape.
      const hint =
        response.status === 401 || response.status === 403
          ? ` The credential itself was rejected, which is not something this code can fix: ` +
            `check that FISH_API_KEY in the deployment environment is current and belongs to ` +
            `the same Fish Audio account as the voice id. Key in use: ${describeKeyShape(config.apiKey)}.`
          : "";

      return {
        ok: false,
        failure: retryable ? "provider_error" : "rejected",
        message: detail
          ? `Fish Audio refused the request (${response.status}): ${detail}.${hint}`
          : `Fish Audio refused the request (${response.status}).${hint}`,
        status: response.status,
      };
    }

    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength === 0) {
      return { ok: false, failure: "provider_error", message: "Fish Audio returned no audio." };
    }

    return {
      ok: true,
      audio: buffer,
      contentType: response.headers.get("content-type") || "audio/mpeg",
      model: config.model,
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      failure: aborted ? "timeout" : "provider_error",
      message: aborted
        ? `Fish Audio did not answer within ${Math.round((Date.now() - startedAt) / 1000)} seconds.`
        : "Could not reach Fish Audio.",
    };
  } finally {
    clearTimeout(timeout);
  }
}
