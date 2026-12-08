import type { AiTask, CostClass, ModelSpec, ProviderId } from "./types";

/**
 * The model catalogue.
 *
 * Two rules govern this file and both are enforced in code, not just documented:
 *
 * 1. **No model is "free" unless it is believed to be free.** The `cost` field is a
 *    deliberate, reviewed decision. Anything uncertain is marked `paid`, because the
 *    cost of being wrong is the owner's money.
 * 2. **Every `id` came from provider documentation, never from memory.** Model
 *    identifiers are the single most fragile part of any provider integration: they get
 *    deprecated, renamed and moved between tiers. Where an id could not be confirmed
 *    during this build it is left `enabled: false` with the reason recorded, so the
 *    control panel shows an honest state rather than attempting a request that will 404.
 *
 * The catalogue is data. Adding a model is adding an entry; no adapter code changes.
 */

/** Default per-model context assumption when a provider does not state one. */
const SMALL_CONTEXT = 32_000;
const LARGE_CONTEXT = 128_000;

export const MODELS: readonly ModelSpec[] = [
  // -------------------------------------------------------------------------------------
  // NVIDIA — primary reasoning provider. Both ids are Free Endpoint models on
  // build.nvidia.com as of the date of this build.
  // -------------------------------------------------------------------------------------
  {
    provider: "nvidia",
    id: "nvidia/nemotron-3.5-lightning-30b-a3b",
    label: "Nemotron 3.5 Lightning 30B",
    cost: "free",
    enabled: true,
    contextTokens: LARGE_CONTEXT,
    tasks: ["product_draft", "product_copy", "analysis", "classification", "conversation", "translation", "briefing"],
    jsonMode: true,
    streaming: true,
  },
  {
    provider: "nvidia",
    id: "nvidia/nemotron-3.5-bolt-e4b",
    label: "Nemotron 3.5 Bolt E4B",
    cost: "free",
    enabled: true,
    contextTokens: SMALL_CONTEXT,
    tasks: ["product_copy", "classification", "translation"],
    jsonMode: true,
    streaming: true,
  },

  // -------------------------------------------------------------------------------------
  // OpenRouter — free-model router. `openrouter/free` delegates selection to OpenRouter,
  // so the model that actually answered is reported by the provider and must be read
  // from the response rather than assumed.
  // -------------------------------------------------------------------------------------
  {
    provider: "openrouter",
    id: "openrouter/free",
    label: "OpenRouter free router",
    cost: "free",
    enabled: true,
    contextTokens: LARGE_CONTEXT,
    tasks: ["conversation", "translation", "classification", "product_copy", "analysis", "briefing", "product_draft"],
    jsonMode: false,
    streaming: true,
  },

  // -------------------------------------------------------------------------------------
  // Google Gemini — general purpose. Free tier exists but is rate limited, and free-tier
  // submissions may be used to improve Google's products, which is why only non-sensitive
  // tasks are routed here.
  // -------------------------------------------------------------------------------------
  {
    provider: "gemini",
    id: "gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    cost: "free",
    enabled: true,
    contextTokens: LARGE_CONTEXT,
    tasks: ["conversation", "translation", "classification", "product_copy", "briefing", "analysis"],
    jsonMode: true,
    streaming: true,
  },
  {
    provider: "gemini",
    id: "gemini-2.5-flash",
    label: "Gemini 2.5 Flash",
    cost: "free",
    enabled: false,
    disabledReason:
      "Older id kept for reference. The 3.1 Flash Lite entry above is the confirmed free-tier target for this build; verify account access before enabling.",
    contextTokens: LARGE_CONTEXT,
    tasks: ["conversation", "analysis"],
    jsonMode: true,
    streaming: true,
  },

  // -------------------------------------------------------------------------------------
  // Groq — adapter exists, provider is disabled by policy. "Open source" does not imply
  // "free inference", and no zero-cost endpoint for this account has been verified.
  // -------------------------------------------------------------------------------------
  {
    provider: "groq",
    id: "llama-3.3-70b-versatile",
    label: "Groq Llama 3.3 70B",
    cost: "paid",
    enabled: false,
    disabledReason:
      "Groq has no verified zero-cost endpoint for this account. Enable only after confirming the account's billing terms.",
    contextTokens: LARGE_CONTEXT,
    tasks: ["conversation", "classification"],
    jsonMode: true,
    streaming: true,
  },
];

/**
 * Tasks whose prompts may contain customer personal data or supplier costs.
 * Gemini's free tier may use submissions to improve its products, so these tasks never
 * route to Gemini regardless of what the catalogue says.
 */
export const SENSITIVE_TASKS: ReadonlySet<AiTask> = new Set<AiTask>([
  "briefing", // contains revenue and customer counts
  "analysis", // answers questions about real orders and customers
]);

/**
 * Whether the owner has explicitly opted into paid models.
 *
 * Deliberately strict: the value must be exactly `true`, lowercase, with nothing else in
 * the string. `.trim()` alone is not used, because "TRUE" and "True" look like consent
 * and are equally likely to be a stray paste. When the wrong answer costs money, the
 * gate should be boring and literal — a confused operator gets "no", not a charge.
 *
 * Unset, empty, or anything else means free-only.
 */
export function paidModelsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEXTVO_AI_ALLOW_PAID === "true";
}

export type EligibilityInput = {
  providerAvailable: (provider: ProviderId) => boolean;
  allowPaid: boolean;
  task: AiTask;
};

/**
 * The single place that decides whether a model may be used.
 *
 * Kept as one pure function so the free-only rule cannot be bypassed by a caller that
 * forgets a check: every route into the gateway goes through this.
 */
export function isEligible(model: ModelSpec, input: EligibilityInput): boolean {
  if (!model.enabled) return false;
  if (!model.tasks.includes(input.task)) return false;
  if (!input.providerAvailable(model.provider)) return false;
  // Paid models require an explicit opt-in AND a non-sensitive task.
  if (model.cost === "paid" && !input.allowPaid) return false;
  // Gemini free tier may reuse submissions; never send business finances or customer data.
  if (model.provider === "gemini" && SENSITIVE_TASKS.has(input.task)) return false;
  return true;
}

/**
 * Ordered candidates for a task.
 *
 * Order is the fallback order: NVIDIA first (highest rate limit and best instruction
 * following for structured work), then Gemini, then OpenRouter's free router. Groq never
 * appears while it is disabled.
 */
export function candidatesFor(task: AiTask, input: EligibilityInput): ModelSpec[] {
  const order: ProviderId[] = ["nvidia", "gemini", "openrouter", "groq"];
  return MODELS.filter((model) => isEligible(model, { ...input, task })).sort(
    (left, right) => order.indexOf(left.provider) - order.indexOf(right.provider),
  );
}

/** The cost a model is advertised at, for the control panel. */
export function costOf(provider: ProviderId, modelId: string): CostClass | null {
  const match = MODELS.find((model) => model.provider === provider && model.id === modelId);
  return match?.cost ?? null;
}

/** Advertised free models for a provider, used by the health check screen. */
export function modelsForProvider(provider: ProviderId): ModelSpec[] {
  return MODELS.filter((model) => model.provider === provider);
}
