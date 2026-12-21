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
  const onExternalAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });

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
    if (aborted && input.signal?.aborted) {
      // The caller left. Non-retryable: the gateway must not try another model for
      // an abandoned request.
      return { ok: false, status: 499, message: "The request was cancelled.", retryable: false };
    }
    return {
      ok: false,
      status: aborted ? 504 : 502,
      message: aborted ? "The AI provider timed out." : "The AI provider could not be reached.",
      retryable: true,
    };
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", onExternalAbort);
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
    stream: (input) => streamChatCompletions(baseUrl, extraHeaders, input),
  };
}

/**
 * Reads one `data:` line from an SSE buffer, returning the parsed payload or null.
 *
 * Exported so the parser — the part that actually breaks when a provider changes its
 * stream framing — can be tested without a network.
 */
export function parseSseDataLine(line: string): { done: boolean; payload: Record<string, unknown> | null } {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return { done: false, payload: null };
  const data = trimmed.slice(5).trim();
  if (data === "[DONE]") return { done: true, payload: null };
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { done: false, payload: parsed as Record<string, unknown> };
    }
    return { done: false, payload: null };
  } catch {
    // A provider that emits keep-alive comments or split JSON must not kill the stream.
    return { done: false, payload: null };
  }
}

/**
 * Content-only delta. Reasoning side-channels (`reasoning_content`, `reasoning`) are
 * deliberately excluded: they are internal chain-of-thought, and the streaming voice
 * pipeline must never speak them. The full-text accumulator still reads them so a
 * reasoning-only model can produce a complete answer.
 */
export function contentFromSsePayload(payload: Record<string, unknown>): string {
  const choices = Array.isArray(payload.choices) ? (payload.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0];
  if (!first) return "";
  const delta = (first.delta ?? {}) as Record<string, unknown>;
  return typeof delta.content === "string" ? delta.content : "";
}

/** Pulls the text delta (content or reasoning side-channel) out of one stream payload. */
export function deltaFromSsePayload(payload: Record<string, unknown>): { delta: string; finishReason: string | null } {
  const choices = Array.isArray(payload.choices) ? (payload.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0];
  if (!first) return { delta: "", finishReason: null };
  const delta = (first.delta ?? {}) as Record<string, unknown>;
  const text = [delta.content, delta.reasoning_content, delta.reasoning].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  const finishReason = typeof first.finish_reason === "string" ? first.finish_reason : null;
  return { delta: text ?? "", finishReason };
}

/**
 * Streaming variant of `callChatCompletions`.
 *
 * Same request, same error classification, same "never throw, never relay the provider
 * body" rules — the only difference is that deltas are forwarded as they arrive. When
 * the stream ends without a single delta the result is a retryable failure, so the
 * gateway falls back to the non-streaming path instead of returning nothing.
 */
export async function streamChatCompletions(
  baseUrl: string,
  headers: Record<string, string>,
  input: ProviderCall & { onDelta: (delta: string) => void },
  /** Provider-specific body fields (NVIDIA's `chat_template_kwargs`, …). */
  extraBody: Record<string, unknown> = {},
): Promise<ProviderResult> {
  const doFetch = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs || OPENAI_COMPATIBLE_DEFAULT_TIMEOUT);
  const onExternalAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const body: Record<string, unknown> = {
      model: input.model,
      messages: input.messages,
      max_tokens: input.maxTokens,
      temperature: input.temperature,
      stream: true,
      ...extraBody,
    };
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
    if (!response.body) {
      return { ok: false, status: 502, message: "The AI provider returned no stream.", retryable: true };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let finishReason: string | null = null;
    let sawDone = false;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = parseSseDataLine(line);
        if (parsed.done) {
          sawDone = true;
          break;
        }
        if (!parsed.payload) continue;
        const { delta, finishReason: reason } = deltaFromSsePayload(parsed.payload);
        if (delta) text += delta;
        // Only `content` is forwarded: a reasoning side-channel is internal working
        // text, and onDelta feeds a transcript the owner reads and a voice that speaks.
        const content = contentFromSsePayload(parsed.payload);
        if (content) input.onDelta(content);
        if (reason) finishReason = reason;
      }
      if (sawDone) break;
    }

    if (!text.trim()) {
      return { ok: false, status: 502, message: "The AI provider returned an empty answer.", retryable: true };
    }
    return { ok: true, text, finishReason };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    if (aborted && input.signal?.aborted) {
      return { ok: false, status: 499, message: "The request was cancelled.", retryable: false };
    }
    return {
      ok: false,
      status: aborted ? 504 : 502,
      message: aborted ? "The AI provider timed out." : "The AI provider could not be reached.",
      retryable: true,
    };
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", onExternalAbort);
  }
}
