import { candidatesFor, paidModelsAllowed } from "./registry";
import { preferModel } from "@/lib/ai-model-panel";
import { checkBudget, DEFAULT_BUDGETS, nullSink, type BudgetConfig, type UsageSink } from "./usage";
import type {
  AiAttempt,
  AiFailure,
  AiRequest,
  AiResult,
  ModelSpec,
  ProviderAdapter,
  ProviderId,
  ProviderResult,
} from "./types";
import { geminiAdapter } from "./providers/gemini";
import { groqAdapter, nvidiaAdapter, openRouterAdapter } from "./providers/nvidia";

/**
 * The NEXTVO AI gateway.
 *
 * One server-side entry point that both agents use. It owns the decisions that must be
 * identical everywhere: which model, whether it may be used, what happens when it fails,
 * and what gets recorded.
 *
 * Design rules enforced here rather than trusted to callers:
 *
 * 1. **Free only, by default.** A model marked `paid` is never selected unless
 *    `NEXTVO_AI_ALLOW_PAID=true`. There is no code path that escalates to paid to make a
 *    request succeed.
 * 2. **Genuine fallback.** Every eligible model is tried in order until one answers. A
 *    broken NVIDIA key does not take the assistant offline while Gemini is healthy.
 * 3. **Bounded everything.** Each attempt has its own timeout, and the total number of
 *    attempts is capped, so a provider that hangs cannot hold a serverless function open.
 * 4. **Every attempt is recorded**, including failures, because "why is this slow" is
 *    answered by the failed attempts, not by the one that worked.
 */

export const ADAPTERS: Record<ProviderId, ProviderAdapter> = {
  nvidia: nvidiaAdapter,
  openrouter: openRouterAdapter,
  gemini: geminiAdapter,
  groq: groqAdapter,
};

export type GatewayOptions = {
  env?: NodeJS.ProcessEnv;
  sink?: UsageSink;
  budgets?: BudgetConfig;
  adapters?: Partial<Record<ProviderId, ProviderAdapter>>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Caps total attempts, so one request cannot walk the whole catalogue. */
  maxAttempts?: number;
  /** Retries for a *retryable* failure on the same model before moving on. */
  retriesPerModel?: number;
  /**
   * Caller-side cancellation threaded to every adapter attempt. Aborting stops the
   * provider request and makes further attempts non-retryable (499), so an abandoned
   * stream cannot walk the fallback chain burning credits.
   */
  signal?: AbortSignal;
};

function adapterFor(provider: ProviderId, options: GatewayOptions): ProviderAdapter {
  return options.adapters?.[provider] ?? ADAPTERS[provider];
}

function apiKeyFor(provider: ProviderId, env: NodeJS.ProcessEnv): string | null {
  const name = adapterFor(provider, {}).keyEnv;
  const value = env[name]?.trim();
  return value ? value : null;
}

/**
 * Which providers this deployment can actually reach.
 *
 * A provider with no key is not "available", which means the gateway will not waste an
 * attempt on it and the control panel can show an honest readiness state.
 */
export function availableProviders(env: NodeJS.ProcessEnv = process.env): ProviderId[] {
  return (Object.keys(ADAPTERS) as ProviderId[]).filter((provider) => {
    const name = ADAPTERS[provider].keyEnv;
    return Boolean(env[name]?.trim());
  });
}

/** Default token ceiling per task. Briefings and analyses are longer than a classification. */
const DEFAULT_MAX_TOKENS: Record<AiRequest["task"], number> = {
  product_draft: 3000,
  product_copy: 2000,
  briefing: 1800,
  analysis: 1800,
  classification: 120,
  conversation: 900,
  translation: 600,
};

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Runs a request through the provider chain.
 *
 * Returns a result for every outcome. Nothing here throws: a caller in a route handler
 * needs a status code and a sentence it can show, not a stack trace.
 */
export async function generate(request: AiRequest, options: GatewayOptions = {}): Promise<AiResult> {
  const env = options.env ?? process.env;
  const sink = options.sink ?? nullSink;
  const budgets = options.budgets ?? DEFAULT_BUDGETS;
  const now = options.now ?? (() => new Date());
  const maxAttempts = options.maxAttempts ?? 4;

  if (request.messages.length === 0) {
    return { ok: false, failure: "invalid_output", message: "The request had no messages.", attempts: [] };
  }

  // 1. Budget. Checked before any provider is contacted, because the point of a budget
  //    is to prevent the call rather than to explain it afterwards.
  const budget = await checkBudget(request.task, sink, budgets, now);
  if (!budget.allowed) {
    return { ok: false, failure: budget.failure, message: budget.reason, attempts: [] };
  }

  // 2. Eligibility. `availableProviders` is injected rather than read from the environment
  //    directly inside the registry, so a test can present a provider that does not exist.
  const available = availableProviders(env);
  // The owner's panel preference moves to the front of the *eligible* chain; it never
  // widens it (see preferModel — an ineligible preference is an honest no-op).
  const candidates = preferModel(
    candidatesFor(request.task, {
      providerAvailable: (provider) => available.includes(provider),
      allowPaid: paidModelsAllowed(env),
      task: request.task,
    }),
    request.forceModel ?? null,
  );

  // What the owner's saved preference asked for, judged against THIS task's eligible
  // chain. A preference missing from the chain is reported with a reason — never
  // silently dropped, which is exactly how a saved model used to vanish at runtime.
  const requestedChoice = request.forceModel ?? null;
  const requestedInfo = requestedChoice
    ? candidates.some((model) => model.provider === requestedChoice.provider && model.id === requestedChoice.id)
      ? { provider: requestedChoice.provider, id: requestedChoice.id, used: true as const }
      : {
          provider: requestedChoice.provider,
          id: requestedChoice.id,
          used: false as const,
          reason: `The selected model is not eligible for the "${request.task}" task right now (it is not enabled for that task, its provider is unavailable, or paid models are off).`,
        }
    : undefined;

  // Strict mode: the selected model only. An ineligible selection fails here, visibly,
  // instead of the chain quietly answering with a different model.
  if (request.strictModel && requestedInfo && !requestedInfo.used) {
    return {
      ok: false,
      failure: "strict_model_unavailable",
      message: `Strict model mode is on, and the selected model cannot run the "${request.task}" task: ${requestedInfo.reason} No other model was tried.`,
      attempts: [],
      requested: requestedInfo,
    };
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      failure: available.length === 0 ? "no_eligible_model" : "no_eligible_model",
      message:
        available.length === 0
          ? "No AI provider is configured. Add an API key for NVIDIA, OpenRouter or Gemini."
          : "No free AI model is available for this task. Nothing was sent.",
      attempts: [],
    };
  }

  const attempts: AiAttempt[] = [];
  // One id per generate/stream call: groups this turn's attempts in the usage log.
  const turnId = crypto.randomUUID();
  const maxTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS[request.task];
  const temperature = request.temperature ?? 0;
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retriesPerModel = options.retriesPerModel ?? 1;

  // 3. Walk the chain.
  for (const model of candidates.slice(0, maxAttempts)) {
    const apiKey = apiKeyFor(model.provider, env);
    if (!apiKey) continue;

    for (let attemptIndex = 0; attemptIndex <= retriesPerModel; attemptIndex += 1) {
      if (attempts.length >= maxAttempts) break;
      const startedAt = Date.now();
      const result = await callModel(model, apiKey, request, { maxTokens, temperature, timeoutMs, options });
      const latencyMs = Date.now() - startedAt;

      const attempt: AiAttempt = {
        provider: model.provider,
        model: model.id,
        latencyMs,
        ok: result.ok,
        status: result.ok ? undefined : result.status,
        failure: result.ok ? undefined : failureFor(result),
      };
      attempts.push(attempt);

      void sink.record({
        agent: request.agent,
        task: request.task,
        provider: model.provider,
        model: model.id,
        cost: model.cost,
        latencyMs,
        ok: result.ok,
        failure: attempt.failure,
        status: attempt.status,
        at: now().toISOString(),
        turnId,
        requestedProvider: requestedChoice?.provider,
        requestedModel: requestedChoice?.id,
        attemptIndex: attempts.length,
        fallbackUsed: attempts.length > 1,
      });

      if (result.ok) {
        return {
          ok: true,
          text: result.text,
          provider: model.provider,
          model: model.id,
          latencyMs,
          attempts,
          fallbackUsed: attempts.length > 1,
          requested: requestedInfo,
        };
      }

      // A non-retryable failure will fail identically on the same model, so move on to
      // the next provider rather than burning the retry budget.
      if (!result.retryable) break;
    }
  }

  const timedOut = attempts.length > 0 && attempts.every((attempt) => attempt.failure === "timeout");
  return {
    ok: false,
    failure: timedOut ? "timeout" : "all_unavailable",
    message: timedOut
      ? "Every AI provider timed out. Try again in a moment."
      : "All free AI providers are unavailable right now. Nothing was charged and nothing was changed.",
    attempts,
  };
}

function failureFor(result: Extract<ProviderResult, { ok: false }>): AiFailure {
  return result.status === 504 ? "timeout" : "provider_error";
}

/**
 * Streaming twin of `generate`.
 *
 * Same budget, same eligibility, same fallback chain, same attempt recording — the
 * only difference is that text is forwarded through `onDelta` as it arrives instead of
 * being returned in one piece. Three properties matter to callers:
 *
 * 1. **A provider without a streaming path still works.** Its whole answer is emitted
 *    as a single delta, so the caller never branches on capability.
 * 2. **A stream that fails mid-flight falls back exactly like `generate` does**, which
 *    means the caller may see partial deltas followed by a fresh attempt. Consumers
 *    must therefore treat the final result as authoritative and replace provisional
 *    text with it — that is what stops a retried answer from appearing twice.
 * 3. **The returned `text` is always the complete answer**, never a prefix, so
 *    conversation history stays correct regardless of what was streamed.
 */
export async function generateStream(
  request: AiRequest,
  options: GatewayOptions = {},
  onDelta: (delta: string) => void,
): Promise<AiResult> {
  const env = options.env ?? process.env;
  const sink = options.sink ?? nullSink;
  const budgets = options.budgets ?? DEFAULT_BUDGETS;
  const now = options.now ?? (() => new Date());
  const maxAttempts = options.maxAttempts ?? 4;

  if (request.messages.length === 0) {
    return { ok: false, failure: "invalid_output", message: "The request had no messages.", attempts: [] };
  }

  const budget = await checkBudget(request.task, sink, budgets, now);
  if (!budget.allowed) {
    return { ok: false, failure: budget.failure, message: budget.reason, attempts: [] };
  }

  const available = availableProviders(env);
  // The owner's panel preference moves to the front of the *eligible* chain; it never
  // widens it (see preferModel — an ineligible preference is an honest no-op).
  const candidates = preferModel(
    candidatesFor(request.task, {
      providerAvailable: (provider) => available.includes(provider),
      allowPaid: paidModelsAllowed(env),
      task: request.task,
    }),
    request.forceModel ?? null,
  );

  // What the owner's saved preference asked for, judged against THIS task's eligible
  // chain. A preference missing from the chain is reported with a reason — never
  // silently dropped, which is exactly how a saved model used to vanish at runtime.
  const requestedChoice = request.forceModel ?? null;
  const requestedInfo = requestedChoice
    ? candidates.some((model) => model.provider === requestedChoice.provider && model.id === requestedChoice.id)
      ? { provider: requestedChoice.provider, id: requestedChoice.id, used: true as const }
      : {
          provider: requestedChoice.provider,
          id: requestedChoice.id,
          used: false as const,
          reason: `The selected model is not eligible for the "${request.task}" task right now (it is not enabled for that task, its provider is unavailable, or paid models are off).`,
        }
    : undefined;

  // Strict mode: the selected model only. An ineligible selection fails here, visibly,
  // instead of the chain quietly answering with a different model.
  if (request.strictModel && requestedInfo && !requestedInfo.used) {
    return {
      ok: false,
      failure: "strict_model_unavailable",
      message: `Strict model mode is on, and the selected model cannot run the "${request.task}" task: ${requestedInfo.reason} No other model was tried.`,
      attempts: [],
      requested: requestedInfo,
    };
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      failure: "no_eligible_model",
      message:
        available.length === 0
          ? "No AI provider is configured. Add an API key for NVIDIA, OpenRouter or Gemini."
          : "No free AI model is available for this task. Nothing was sent.",
      attempts: [],
    };
  }

  const attempts: AiAttempt[] = [];
  // One id per generate/stream call: groups this turn's attempts in the usage log.
  const turnId = crypto.randomUUID();
  const maxTokens = request.maxTokens ?? DEFAULT_MAX_TOKENS[request.task];
  const temperature = request.temperature ?? 0;
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retriesPerModel = options.retriesPerModel ?? 1;

  for (const model of candidates.slice(0, maxAttempts)) {
    if (options.signal?.aborted) break;
    const apiKey = apiKeyFor(model.provider, env);
    if (!apiKey) continue;

    for (let attemptIndex = 0; attemptIndex <= retriesPerModel; attemptIndex += 1) {
      if (attempts.length >= maxAttempts) break;
      if (options.signal?.aborted) break;
      const startedAt = Date.now();
      const adapter = adapterFor(model.provider, options);

      let result: ProviderResult;
      if (model.streaming && adapter.stream) {
        result = await adapter.stream({
          apiKey,
          model: model.id,
          messages: request.messages,
          maxTokens,
          temperature,
          json: false,
          timeoutMs,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
          onDelta,
        });
        // A stream that produced nothing usable is not a success; fall through to the
        // non-streaming path on the same model rather than reporting an empty answer.
        if (!result.ok && result.retryable) {
          result = await callModel(model, apiKey, request, { maxTokens, temperature, timeoutMs, options });
          if (result.ok) onDelta(result.text);
        }
      } else {
        result = await callModel(model, apiKey, request, { maxTokens, temperature, timeoutMs, options });
        if (result.ok) onDelta(result.text);
      }

      const latencyMs = Date.now() - startedAt;
      const attempt: AiAttempt = {
        provider: model.provider,
        model: model.id,
        latencyMs,
        ok: result.ok,
        status: result.ok ? undefined : result.status,
        failure: result.ok ? undefined : failureFor(result),
      };
      attempts.push(attempt);

      void sink.record({
        agent: request.agent,
        task: request.task,
        provider: model.provider,
        model: model.id,
        cost: model.cost,
        latencyMs,
        ok: result.ok,
        failure: attempt.failure,
        status: attempt.status,
        at: now().toISOString(),
        turnId,
        requestedProvider: requestedChoice?.provider,
        requestedModel: requestedChoice?.id,
        attemptIndex: attempts.length,
        fallbackUsed: attempts.length > 1,
      });

      if (result.ok) {
        return {
          ok: true,
          text: result.text,
          provider: model.provider,
          model: model.id,
          latencyMs,
          attempts,
          fallbackUsed: attempts.length > 1,
          requested: requestedInfo,
        };
      }

      if (!result.retryable) break;
    }
  }

  const timedOut = attempts.length > 0 && attempts.every((attempt) => attempt.failure === "timeout");
  return {
    ok: false,
    failure: timedOut ? "timeout" : "all_unavailable",
    message: timedOut
      ? "Every AI provider timed out. Try again in a moment."
      : "All free AI providers are unavailable right now. Nothing was charged and nothing was changed.",
    attempts,
  };
}

async function callModel(
  model: ModelSpec,
  apiKey: string,
  request: AiRequest,
  run: { maxTokens: number; temperature: number; timeoutMs: number; options: GatewayOptions },
): Promise<ProviderResult> {
  const adapter = adapterFor(model.provider, run.options);
  return adapter.call({
    apiKey,
    model: model.id,
    messages: request.messages,
    maxTokens: run.maxTokens,
    temperature: run.temperature,
    // JSON mode is only requested where the model supports it; otherwise the prompt
    // itself must ask for JSON and the caller validates the result.
    json: Boolean(request.json) && model.jsonMode,
    timeoutMs: run.timeoutMs,
    fetchImpl: run.options.fetchImpl,
    signal: run.options.signal,
  });
}

/**
 * Provider health, for the control panel.
 *
 * Sends a deliberately tiny request per provider and reports what came back. It does not
 * verify a *model* — that is `checkModel` — because a provider can be reachable while the
 * configured model id has been retired, which is the failure that actually happens.
 */
export async function checkProviders(
  options: GatewayOptions = {},
): Promise<
  Array<{ provider: ProviderId; configured: boolean; reachable: boolean; detail: string; latencyMs: number | null }>
> {
  const env = options.env ?? process.env;
  const results: Array<{
    provider: ProviderId;
    configured: boolean;
    reachable: boolean;
    detail: string;
    latencyMs: number | null;
  }> = [];

  for (const provider of Object.keys(ADAPTERS) as ProviderId[]) {
    const adapter = adapterFor(provider, options);
    const apiKey = env[adapter.keyEnv]?.trim();
    if (!apiKey) {
      results.push({
        provider,
        configured: false,
        reachable: false,
        detail: `${adapter.keyEnv} is not set.`,
        latencyMs: null,
      });
      continue;
    }
    const startedAt = Date.now();
    // A one-token request: enough to prove the key and endpoint, cheap enough to run on
    // demand from a settings screen.
    const result = await adapter.call({
      apiKey,
      model:
        provider === "nvidia"
          ? "nvidia/nemotron-3.5-lightning-30b-a3b"
          : provider === "gemini"
            ? "gemini-3.1-flash-lite"
            : "openrouter/free",
      messages: [{ role: "user", content: "Reply with the single word: ready" }],
      maxTokens: 8,
      temperature: 0,
      json: false,
      timeoutMs: 15_000,
      fetchImpl: options.fetchImpl,
    });
    results.push({
      provider,
      configured: true,
      reachable: result.ok,
      detail: result.ok ? "Responded." : result.message,
      latencyMs: Date.now() - startedAt,
    });
  }

  return results;
}
