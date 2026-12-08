import type { ProviderAdapter, ProviderResult } from "../types";
import { classifyStatus } from "./openai-compatible";

/**
 * Google Gemini via the official Developer API.
 *
 * Gemini does not speak OpenAI's format. The differences that matter here:
 *
 * - The model id is part of the URL path, not the body.
 * - System instructions go in `systemInstruction`, separate from `contents`.
 * - Roles are `user` / `model`, not `user` / `assistant`.
 * - `max_tokens` is `generationConfig.maxOutputTokens`.
 * - The key is a query parameter, which means it appears in URLs. It must never be
 *   logged, and the request is never retried against a logged URL.
 * - The reply lives in `candidates[0].content.parts[*].text`, which may be several parts.
 */

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

type GeminiPart = { text?: unknown };
type GeminiResponse = {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: unknown;
  }>;
  promptFeedback?: { blockReason?: unknown };
};

export function geminiEndpoint(model: string): string {
  // Model ids are supplied by the registry, but this defends against a stray slash
  // turning a path segment into a different endpoint.
  return `${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`;
}

export function geminiBody(input: {
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  maxTokens: number;
  temperature: number;
  json: boolean;
}): Record<string, unknown> {
  const system = input.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  const contents = input.messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      // Gemini uses "model" for the assistant side. Sending "assistant" is accepted by
      // some versions and rejected by others, so the documented value is used.
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: message.content }],
    }));

  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
    generationConfig: {
      maxOutputTokens: input.maxTokens,
      temperature: input.temperature,
      ...(input.json ? { responseMimeType: "application/json" } : {}),
    },
  };
}

export function textFromGemini(payload: GeminiResponse): string | null {
  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();
  return text.length > 0 ? text : null;
}

async function geminiCall(input: Parameters<ProviderAdapter["call"]>[0]): Promise<ProviderResult> {
  const doFetch = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);

  try {
    const response = await doFetch(geminiEndpoint(input.model), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": input.apiKey },
      body: JSON.stringify(geminiBody(input)),
      signal: controller.signal,
    });

    if (!response.ok) {
      const { retryable, message } = classifyStatus(response.status);
      return { ok: false, status: response.status, message, retryable };
    }

    const payload = (await response.json()) as GeminiResponse;
    // A safety block is not a network failure and retrying the same prompt will block
    // again, so it is reported as non-retryable.
    if (payload.promptFeedback?.blockReason) {
      return {
        ok: false,
        status: 200,
        message: "The AI provider refused this content.",
        retryable: false,
      };
    }

    const text = textFromGemini(payload);
    if (!text) return { ok: false, status: 502, message: "The AI provider returned an empty answer.", retryable: true };
    return {
      ok: true,
      text,
      finishReason:
        typeof payload.candidates?.[0]?.finishReason === "string"
          ? (payload.candidates[0].finishReason as string)
          : null,
    };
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

export const geminiAdapter: ProviderAdapter = {
  id: "gemini",
  keyEnv: "GEMINI_API_KEY",
  call: geminiCall,
};
