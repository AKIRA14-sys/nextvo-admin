import type { ProviderAdapter, ProviderCall, ProviderResult } from "../types";

/**
 * Shared request handling for every provider that speaks OpenAI's chat completions
 * format (NVIDIA, OpenRouter, Groq). Gemini does not, and has its own adapter.
 *
 * Three behaviours are deliberate and identical across providers:
 *
 * - **Never throw.** A provider failure is data, because the gateway has to decide
 *   whether to fall back and the caller has to be told something true.
 * - **Never relay the provider's body.** Error payloads can echo the prompt back, and
 *   the prompt may contain supplier costs. Only the status and our own wording leave
 *   this module.
 * - **Bound every request with AbortController.** An unbounded fetch inside a serverless
 *   function is how a route times out with no useful error.
 */

export const OPENAI_COMPATIBLE_DEFAULT_TIMEOUT = 30_000;

export type OpenAiCompatibleOptions = {
  baseUrl: string;
  /** Extra headers a provider needs for attribution. Never contains a secret. */
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
};

export function openAiCompatibleCall(options: OpenAiCompatibleOptions, input: ProviderCall): Promise<ProviderResult> {
  return callChatCompletions(options.baseUrl, options.extraHeaders ?? {}, input, options.fetchImpl);
}

/**
 * Parses an OpenAI-compatible response into text.
 *
 * Reasoning models sometimes put their answer in a side channel with `content` empty,
 * which was a real failure in this codebase's drafting feature. All three known fields
 * are checked before reporting an empty answer.
 */
export function textFromCompletion(payload: unknown): { text: string; finishReason: string | null } | null {
  const choices = (payload as { choices?: unknown })?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as {
    message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
    finish_reason?: unknown;
  };
  const message = first.message ?? {};
  const text = [message.content, message.reasoning_content, message.reasoning].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0,
  );
  if (!text) return null;
  return {
    text,
    finishReason: typeof first.finish_reason === "string" ? first.finish_reason : null,
  };
}

/**
 * Categorises an HTTP status into "worth trying the next provider" or "not".
 *
 * 429 and 5xx are transient. A 401 or 404 means the key or the model id is wrong, which
 * will fail identically on retry, so it is not retryable — but the gateway still moves to
 * the next provider, because a broken NVIDIA key should not take Zenitsu offline while
 * Gemini is healthy.
 */
export function classifyStatus(status: number): { retryable: boolean; message: string } {
  if (status === 429) return { retryable: true, message: "The AI provider is rate limiting requests." };
  if (status === 401 || status === 403)
    return { retryable: false, message: "The AI provider rejected the API key for this model." };
  if (status === 404) return { retryable: false, message: "The AI provider does not recognise this model id." };
  if (status === 400) return { retryable: false, message: "The AI provider rejected the request as malformed." };
  if (status >= 500) return { retryable: true, message: "The AI provider had a server error." };
  return { retryable: false, message: "The AI provider rejected the request." };
}

export async function callChatCompletions(
  baseUrl: string,
  headers: Record<string, string>,
  input: ProviderCall,
  fetchImpl?: typeof fetch,
): Promise<ProviderResult> {
  const doFetch = fetchImpl ?? input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs || OPENAI_COMPATIBLE_DEFAULT_TIMEOUT);

  try {
    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages,
      max_tokens: input.maxTokens,
      temperature: input.temperature,
    };
    // Only request JSON mode where the provider documents it. Sending it to a provider
    // that ignores it is harmless, but sending it where it is unsupported can 400.
    if (input.json) body.response_format = { type: "json_object" };

    const response = await doFetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const { retryable, message } = classifyStatus(response.status);
      return { ok: false, status: response.status, message, retryable };
    }

    const payload: unknown = await response.json();
    const parsed = textFromCompletion(payload);
    if (!parsed) {
      return { ok: false, status: 502, message: "The AI provider returned an empty answer.", retryable: true };
    }
    return { ok: true, text: parsed.text, finishReason: parsed.finishReason };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: aborted ? 504 : 502,
      message: aborted ? "The AI provider timed out." : "The AI provider could not be reached.",
      retryable: true,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** Builds an adapter from a base URL and a key lookup, for the OpenAI-shaped providers. */
export function openAiCompatibleAdapter(
  id: ProviderAdapter["id"],
  keyEnv: string,
  baseUrl: string,
  extraHeaders: Record<string, string> = {},
): ProviderAdapter {
  return {
    id,
    keyEnv,
    call: (input) => callChatCompletions(baseUrl, extraHeaders, input),
  };
}
