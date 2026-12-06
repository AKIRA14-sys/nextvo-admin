import { z } from "zod";

/**
 * OpenAI-compatible client for NVIDIA's hosted NIM endpoints.
 *
 * Deliberately not the `openai` package: one function, one request shape, no streaming
 * and no retries, so the bundle and the failure modes stay small. Swapping providers
 * later is `NEXTVO_AI_BASE_URL` + `NEXTVO_AI_MODEL`, because every provider we would
 * realistically move to speaks this same contract.
 *
 * The free NVIDIA tier is licensed for prototyping, not production use. That is a
 * commercial decision for the store owner, not something this module can enforce.
 */

/**
 * Reasoning models emit a thinking trace before their answer, which truncates the
 * JSON we asked for. `nemotron-3.5-lightning` documents disabling it for structured
 * output; on other models the same field is accepted and ignored.
 */
const THINKING_OFF = { enable_thinking: false };

export type NvidiaChatOptions = {
  apiKey: string;
  model: string;
  baseUrl: string;
  system: string;
  user: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type NvidiaChatResult = { ok: true; text: string } | { ok: false; status: number; message: string };

export const AI_DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
export const AI_DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

/**
 * Calls chat completions and returns the assistant's raw text.
 *
 * Never throws: every failure is a result object, because the caller has to answer
 * with an HTTP status and the difference between "no key configured" and "the model
 * returned junk" matters to the person staring at the button.
 */
export async function chatCompletion(options: NvidiaChatOptions): Promise<NvidiaChatResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);

  try {
    const response = await doFetch(`${options.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        messages: [
          { role: "system", content: options.system },
          { role: "user", content: options.user },
        ],
        // Greedy decoding: the same listing must produce the same draft twice, otherwise
        // the owner cannot tell an improved result from a rerolled one.
        temperature: 0,
        max_tokens: options.maxTokens ?? 1200,
        response_format: { type: "json_object" },
        chat_template_kwargs: THINKING_OFF,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Deliberately not relaying the provider's body: it can echo the prompt.
      return {
        ok: false,
        status: response.status === 429 ? 429 : 502,
        message:
          response.status === 429
            ? "The AI service is rate limiting requests. Wait a minute and try again."
            : "The AI service rejected the request.",
      };
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const text = payload.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      return { ok: false, status: 502, message: "The AI service returned an empty answer." };
    }
    return { ok: true, text };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: aborted ? 504 : 502,
      message: aborted ? "The AI service timed out. Try again." : "The AI service could not be reached.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Extracts the first JSON object from a model reply.
 *
 * Even with `response_format: json_object` some models wrap the object in a markdown
 * fence or add a sentence of preamble. Unwrapping is safe; guessing is not, so a
 * reply with no object returns `null` and the caller reports failure.
 */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /* try the next shape */
    }
  }
  return null;
}

/**
 * The exact contract the model is asked to satisfy.
 *
 * Every field is required in the schema so the model cannot silently omit a key and
 * still look successful — it must send `null` or `[]`, which is the signal the editor
 * uses to say "not found in this listing". Length caps mirror the editor's own limits.
 */
export const aiDraftSchema = z.object({
  /** Rewritten description in the store's own voice. Empty when the source is unusable. */
  description: z.string().max(4000),
  /** Packaging contents, only when the source states them. */
  whats_in_the_box: z.array(z.string().max(160)).max(20),
  /** Plain-English steps derived from the source's own usage text. */
  how_to_use: z.array(z.string().max(160)).max(20),
  /** One entry per field the model claims to have found in the source. */
  specifications: z
    .array(
      z.object({
        key: z.string().max(80),
        value: z.string().max(300),
      }),
    )
    .max(40),
  /** Field keys the model looked for and could not find. Shown as a "needs manual entry" count. */
  not_found: z.array(z.string().max(80)).max(40),
  /**
   * Things the model added that were not written in the source, in its own words.
   * Paste mode is allowed to make these assumptions; naming them is what keeps the
   * owner able to correct one before a customer reads it.
   */
  assumed: z.array(z.string().max(200)).max(12).default([]),
});

export type AiDraft = z.infer<typeof aiDraftSchema>;

/**
 * Turns a raw model reply into a validated draft.
 *
 * `allowedSpecKeys` is the current category template. Any specification the model
 * invented outside that list is dropped rather than trusted — the model must not be
 * able to add fields the editor does not render, and a key with a typo would silently
 * vanish from the saved product.
 */
export function readAiDraft(
  text: string,
  allowedSpecKeys: readonly string[],
): { ok: true; draft: AiDraft; dropped: string[] } | { ok: false; reason: string } {
  const raw = extractJsonObject(text);
  if (!raw) return { ok: false, reason: "The AI reply was not valid JSON." };

  const parsed = aiDraftSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "The AI reply did not match the expected shape." };

  const allowed = new Set(allowedSpecKeys);
  const dropped: string[] = [];
  const specifications = parsed.data.specifications.filter((entry) => {
    const usable = allowed.has(entry.key) && entry.value.trim().length > 0;
    if (!usable) dropped.push(entry.key);
    return usable;
  });

  return { ok: true, draft: { ...parsed.data, specifications }, dropped };
}
