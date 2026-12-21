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
 * Model ids whose free tier is verified against the provider's current API reference.
 *
 * Checked 2026-12-05 against docs.fish.audio. The documented enum is
 * `s1, s2-pro, s2.1-pro, s2.1-pro-free, drama-3, s3-pro, s3-pro-free`, and the free
 * developer tier is `s3-pro-free`, which is the same model as `s3-pro` at $0 under
 * fair-use limits.
 *
 * `s2.1-pro-free` is *no longer advertised as free*: it was announced free only through
 * 2026-11-30, and the provider's API reference no longer mentions it as the free tier.
 * It is kept in this list only so an existing configuration does not break outright —
 * see the warning in `readFishConfig`.
 *
 * Neither is a paid id, and a paid id can never be reached through this list.
 */
export const FREE_FISH_MODELS = ["s3-pro-free", "s2.1-pro-free"] as const;
export type FishModel = (typeof FREE_FISH_MODELS)[number];

/**
 * `s3-pro-free`, not `s2.1-pro-free`.
 *
 * Two reasons, both recorded because the second one is a bill:
 *
 * 1. `s3-pro-free` is the provider's current free tier and is the same model as the
 *    recommended `s3-pro`.
 * 2. The fallback for an omitted or unrecognised model header is now **`s3-pro`, the
 *    paid model** — the API reference says so explicitly, and it has changed since an
 *    earlier version of this file assumed `s2.1-pro`. If `s3-pro-free` is ever retired,
 *    the safest failure is an error we can see, never a silent paid request. Defaulting
 *    to the free tier of the *same* model means a retirement is a one-word fix rather
 *    than a rewrite, and this file asserts the free id on every call.
 */
export const DEFAULT_FISH_MODEL: FishModel = "s3-pro-free";

/**
 * The model whose free period the provider has announced an end to.
 *
 * Still accepted from configuration so a deployment that already set it keeps working,
 * but it is no longer the default and `readFishConfig` warns when it is in use.
 */
export const RETIRED_FREE_MODEL = "s2.1-pro-free";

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
/**
 * Reads the voice configuration.
 *
 * `voiceKey` is the NAME of an environment variable, not a voice id. Passing an id here
 * looks up an environment variable named after the id, which does not exist, so the result
 * is `referenceId: null` — no voice at all. The call screen did exactly that, which is why
 * call audio was silent even with a voice configured in settings.
 *
 * `referenceId` is the way to supply an actual id: it wins over the environment lookup, and
 * is still required to be non-empty so nothing is invented.
 */
export function readFishConfig(
  env: NodeJS.ProcessEnv = process.env,
  voiceKey = "FISH_VOICE_ID_ZENITSU",
  referenceId?: string | null,
): FishConfig | null {
  const apiKey = env.FISH_API_KEY?.trim();
  if (!apiKey) return null;

  const rawModel = env.FISH_TTS_MODEL?.trim();
  const model = isFreeFishModel(rawModel) ? rawModel : DEFAULT_FISH_MODEL;

  // `s2.1-pro-free` was announced free only through 2026-11-30. It still resolves, but it
  // is no longer the tier the provider advertises, so say so rather than let a deployment
  // sit on it silently until the first invoice.
  if (model === RETIRED_FREE_MODEL) {
    console.warn(
      "[fish] FISH_TTS_MODEL is s2.1-pro-free, whose announced free period ended 2026-11-30. " +
        `Unset it to use the current free tier (${DEFAULT_FISH_MODEL}).`,
    );
  }

  // An explicit id wins; otherwise read the named variable. Empty strings are not ids.
  const explicit = typeof referenceId === "string" ? referenceId.trim() : "";
  const fromEnv = env[voiceKey]?.trim() || "";
  return { apiKey, referenceId: explicit || fromEnv || null, model };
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
  /**
   * External cancellation — the call ended, the client disconnected, or the phrase was
   * dropped because its round resolved to a tool call. Aborting through this signal
   * stops the request; the result is a failure the caller asked for, not an error.
   */
  signal?: AbortSignal;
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

  if (options.signal?.aborted) {
    return { ok: false, failure: "provider_error", message: "Speech generation was cancelled." };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 45_000);
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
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
    if (aborted && options.signal?.aborted) {
      return { ok: false, failure: "provider_error", message: "Speech generation was cancelled." };
    }
    return {
      ok: false,
      failure: aborted ? "timeout" : "provider_error",
      message: aborted
        ? `Fish Audio did not answer within ${Math.round((Date.now() - startedAt) / 1000)} seconds.`
        : "Could not reach Fish Audio.",
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
