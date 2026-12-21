/**
 * Shared contracts for the NEXTVO AI gateway.
 *
 * Both agents use this file:
 *  - Nezuko: customer-facing, storefront. Never sees supplier costs or admin tools.
 *  - Zenitsu: private admin assistant. Sees business data, still cannot spend money.
 *
 * The gateway itself knows nothing about either agent. Agents supply a task; the gateway
 * picks an eligible model, calls it, falls back if it must, and records what happened.
 */

export type ProviderId = "nvidia" | "openrouter" | "gemini" | "groq";

/**
 * What the caller is trying to do. Model choice is per task rather than per agent,
 * because a 300-character product summary and a multi-step briefing need different
 * things from a model.
 */
export type AiTask =
  | "product_draft" // restructure supplier text into product fields
  | "product_copy" // write listing copy from owner-supplied facts
  | "briefing" // morning/evening business summary
  | "analysis" // answer a business question from tool results
  | "classification" // is this event important enough to interrupt the owner?
  | "conversation" // interactive chat with the owner
  | "translation"; // short text, low stakes

/** Every task the gateway knows, for validation and per-task eligibility reports. */
export const AI_TASKS = [
  "product_draft",
  "product_copy",
  "briefing",
  "analysis",
  "classification",
  "conversation",
  "translation",
] as const satisfies readonly AiTask[];

/**
 * Cost class. `paid` models are refused by the registry unless the owner has explicitly
 * opted in, which is the "free-only financial protection" requirement expressed as code
 * rather than as a promise in a document.
 */
export type CostClass = "free" | "paid";

export type ModelSpec = {
  provider: ProviderId;
  /** The identifier as the provider spells it. Never invented — see registry notes. */
  id: string;
  /** Human label for the control panel. */
  label: string;
  cost: CostClass;
  /** Whether the adapter is wired up. A listed model may be deliberately inactive. */
  enabled: boolean;
  /** Why a model is disabled, shown in the control panel so the reason is not folklore. */
  disabledReason?: string;
  /** Approximate context window, used to bound prompt size before spending a request. */
  contextTokens: number;
  /** Tasks this model is a reasonable choice for, most-preferred first. */
  tasks: AiTask[];
  /** Supports OpenAI-style `response_format: {"type":"json_object"}`. */
  jsonMode: boolean;
  /** Supports token-by-token streaming. */
  streaming: boolean;
};

export type AiMessage = { role: "system" | "user" | "assistant"; content: string };

export type AiRequest = {
  task: AiTask;
  messages: AiMessage[];
  /** Ask for a JSON object back. The gateway still validates the parsed result. */
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  /** Which agent is calling. Recorded with usage; never used to select a model. */
  agent: "zenitsu" | "nezuko" | "system";
  /**
   * The owner's preferred model from the control panel, tried first when it is
   * eligible. It never bypasses eligibility: a disabled, unconfigured or paid-without-
   * opt-in preference is ignored by the gateway and the normal free chain runs.
   */
  forceModel?: { provider: ProviderId; id: string };
  /** Run ONLY the selected model: an ineligible selection fails visibly, never substitutes. */
  strictModel?: boolean;
};

/**
 * Failures are classified because the caller must act differently on each:
 * `all_unavailable` means retry later, `budget_exhausted` means stop, `invalid_output`
 * means the model misbehaved rather than the network.
 */
export type AiFailure =
  | "no_eligible_model"
  | "budget_exhausted"
  | "all_unavailable"
  | "invalid_output"
  | "timeout"
  | "provider_error"
  | "strict_model_unavailable";

export type AiAttempt = {
  provider: ProviderId;
  model: string;
  /** Milliseconds spent on this attempt, including the failure. */
  latencyMs: number;
  ok: boolean;
  failure?: AiFailure;
  status?: number;
};

export type AiSuccess = {
  ok: true;
  text: string;
  provider: ProviderId;
  model: string;
  latencyMs: number;
  /** Every attempt made, including the winning one, oldest first. */
  attempts: AiAttempt[];
  /** True when the first choice failed and a later one answered. */
  fallbackUsed: boolean;
  /** The owner's saved preference for this call, and whether it actually ran. */
  requested?: { provider: ProviderId; id: string; used: boolean; reason?: string };
};

export type AiFailureResult = {
  ok: false;
  failure: AiFailure;
  message: string;
  attempts: AiAttempt[];
  /** Present when a strict-mode selection was the reason nothing ran. */
  requested?: { provider: ProviderId; id: string; used: boolean; reason?: string };
};

export type AiResult = AiSuccess | AiFailureResult;

/** What a provider adapter returns. Adapters never throw; they report. */
export type ProviderResult =
  | { ok: true; text: string; finishReason: string | null }
  | { ok: false; status: number; message: string; retryable: boolean };

export type ProviderCall = {
  apiKey: string;
  model: string;
  messages: AiMessage[];
  maxTokens: number;
  temperature: number;
  json: boolean;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  /**
   * Caller-side cancellation (client disconnected, call ended). An abort through this
   * signal is reported as a non-retryable 499 — never as a timeout, because retrying
   * the chain after the caller left would spend credits for nobody.
   */
  signal?: AbortSignal;
};

export type ProviderAdapter = {
  id: ProviderId;
  /** Environment variable holding the key. Read here, never logged. */
  keyEnv: string;
  call: (input: ProviderCall) => Promise<ProviderResult>;
  /**
   * Optional token-by-token path. Adapters that do not implement it are called through
   * `call` instead and the whole text arrives as one delta — streaming is an
   * optimisation, never a capability difference.
   */
  stream?: (input: ProviderCall & { onDelta: (delta: string) => void }) => Promise<ProviderResult>;
};
