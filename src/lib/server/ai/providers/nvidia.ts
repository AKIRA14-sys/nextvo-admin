import type { ProviderAdapter, ProviderResult } from "../types";
import { classifyStatus, openAiCompatibleAdapter, streamChatCompletions } from "./openai-compatible";

/**
 * NVIDIA NIM — the primary reasoning provider.
 *
 * Hosted at build.nvidia.com behind an OpenAI-compatible surface. The free endpoints are
 * licensed for prototyping rather than production commerce; that is a business decision
 * recorded in the README, not something this adapter can enforce.
 *
 * `enable_thinking: false` is a self-hosted NIM parameter. The hosted API may ignore it,
 * so `textFromCompletion` also reads `reasoning_content` rather than trusting `content`.
 */

export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";

/**
 * Fields only NVIDIA's endpoint understands, attached to both the streaming and the
 * buffered request so the two paths ask for exactly the same completion.
 */
const NVIDIA_EXTRA_BODY = { chat_template_kwargs: { enable_thinking: false } };

/**
 * NVIDIA is the one provider where disabling the reasoning trace has a measurable effect
 * on structured output: a trace spends the token budget before the JSON begins, and the
 * JSON arrives truncated. The flag is attached as `chat_template_kwargs`, which NVIDIA
 * documents; other providers reject unknown fields, so this is not in the shared layer.
 */
async function nvidiaCall(input: Parameters<ProviderAdapter["call"]>[0]): Promise<ProviderResult> {
  const doFetch = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  const onExternalAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const response = await doFetch(`${NVIDIA_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        max_tokens: input.maxTokens,
        temperature: input.temperature,
        ...(input.json ? { response_format: { type: "json_object" } } : {}),
        ...NVIDIA_EXTRA_BODY,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const { retryable, message } = classifyStatus(response.status);
      return { ok: false, status: response.status, message, retryable };
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: Record<string, unknown>; finish_reason?: unknown }>;
    };
    const first = payload.choices?.[0];
    const message = first?.message ?? {};
    const text = [message.content, message.reasoning_content, message.reasoning].find(
      (candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0,
    );
    if (!text) return { ok: false, status: 502, message: "The AI provider returned an empty answer.", retryable: true };
    return {
      ok: true,
      text,
      finishReason: typeof first?.finish_reason === "string" ? first.finish_reason : null,
    };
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

export const nvidiaAdapter: ProviderAdapter = {
  id: "nvidia",
  keyEnv: "NVIDIA_API_KEY",
  call: nvidiaCall,
  // Same endpoint, same extra body, token-by-token. Without this the primary free
  // provider would silently fall back to one big answer while the others streamed.
  stream: (input) =>
    streamChatCompletions(
      NVIDIA_BASE_URL,
      { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
      input,
      NVIDIA_EXTRA_BODY,
    ),
};

/**
 * OpenRouter. `openrouter/free` chooses a free model on the server side, so the model
 * that actually answered is not known in advance. OpenRouter expects attribution headers;
 * they carry no secret and are not required for function.
 */
export const openRouterAdapter = openAiCompatibleAdapter(
  "openrouter",
  "OPENROUTER_API_KEY",
  "https://openrouter.ai/api/v1",
  {
    "HTTP-Referer": "https://nextvo.example",
    "X-Title": "NEXTVO",
  },
);

/** Groq — adapter present so the contract is uniform, refused by the registry. */
export const groqAdapter = openAiCompatibleAdapter("groq", "GROQ_API_KEY", "https://api.groq.com/openai/v1");
