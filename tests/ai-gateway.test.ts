import assert from "node:assert/strict";
import test from "node:test";
import { availableProviders, generate, checkProviders } from "../src/lib/server/ai/gateway";
import {
  candidatesFor,
  isEligible,
  MODELS,
  paidModelsAllowed,
  SENSITIVE_TASKS,
  costOf,
} from "../src/lib/server/ai/registry";
import { checkBudget, DEFAULT_BUDGETS, memorySink } from "../src/lib/server/ai/usage";
import type { AiTask, ProviderAdapter, ProviderId, ProviderResult } from "../src/lib/server/ai/types";

/**
 * These tests exist because the expensive failures here are not crashes:
 *
 * - routing to a paid model by accident
 * - claiming "all providers down" when one is configured
 * - retrying a 401 forever
 * - letting a broken key take the assistant offline while another provider is healthy
 */

const ALL_KEYS = {
  NVIDIA_API_KEY: "nvapi-test",
  OPENROUTER_API_KEY: "or-test",
  GEMINI_API_KEY: "gm-test",
  GROQ_API_KEY: "gq-test",
} as unknown as unknown as NodeJS.ProcessEnv;

const envWith = (keys: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(keys).filter(([, value]) => value !== undefined)) as unknown as NodeJS.ProcessEnv;

/** A provider that always answers with fixed text. */
function healthy(text = "ready"): ProviderAdapter {
  return {
    id: "nvidia",
    keyEnv: "NVIDIA_API_KEY",
    call: async () => ({ ok: true, text, finishReason: "stop" }),
  };
}

/** A provider that always fails with a given status. */
function failing(provider: ProviderId, keyEnv: string, status: number, retryable = false): ProviderAdapter {
  return {
    id: provider,
    keyEnv,
    call: async () => ({ ok: false, status, message: `failed ${status}`, retryable }),
  };
}

const baseRequest = {
  task: "conversation" as AiTask,
  messages: [{ role: "user" as const, content: "hello" }],
  agent: "zenitsu" as const,
};

// ---------------------------------------------------------------------------------------
// Free-only enforcement
// ---------------------------------------------------------------------------------------

test("paid models are refused unless the owner explicitly opts in", () => {
  const paid = MODELS.find((model) => model.cost === "paid");
  assert.ok(paid, "catalogue must contain at least one paid model to prove the rule");
  assert.equal(
    isEligible(paid!, {
      providerAvailable: () => true,
      allowPaid: false,
      task: paid!.tasks[0],
    }),
    false,
  );
});

test("only the exact string true enables paid models", () => {
  // Every near-miss that an operator could plausibly paste. None of them may spend money.
  for (const value of ["TRUE ", "TRUE", "True", " true", "true ", "yes", "1", "on", ""]) {
    assert.equal(
      paidModelsAllowed({ ...ALL_KEYS, NEXTVO_AI_ALLOW_PAID: value } as unknown as NodeJS.ProcessEnv),
      false,
      `value ${JSON.stringify(value)} must not enable paid models`,
    );
  }
  assert.equal(paidModelsAllowed({ NEXTVO_AI_ALLOW_PAID: "true" } as unknown as NodeJS.ProcessEnv), true);
  // And absent entirely is free-only.
  assert.equal(paidModelsAllowed({} as unknown as NodeJS.ProcessEnv), false);
});

test("even with paid enabled, Groq stays disabled while no free endpoint is verified", () => {
  const candidates = candidatesFor("conversation", {
    providerAvailable: () => true,
    allowPaid: true,
    task: "conversation",
  });
  assert.equal(
    candidates.some((model) => model.provider === "groq"),
    false,
  );
});

test("sensitive tasks never route to Gemini, whose free tier may reuse submissions", () => {
  for (const task of SENSITIVE_TASKS) {
    const candidates = candidatesFor(task, { providerAvailable: () => true, allowPaid: true, task });
    assert.equal(
      candidates.some((model) => model.provider === "gemini"),
      false,
      `${task} must not reach Gemini`,
    );
  }
  // A non-sensitive task may.
  const safe = candidatesFor("translation", { providerAvailable: () => true, allowPaid: false, task: "translation" });
  assert.ok(safe.some((model) => model.provider === "gemini"));
});

test("every catalogue entry states a cost class, and every free one is enabled or explained", () => {
  for (const model of MODELS) {
    assert.ok(model.cost === "free" || model.cost === "paid", `${model.id} needs a cost class`);
    if (!model.enabled) assert.ok(model.disabledReason, `${model.id} is disabled without a reason`);
  }
  assert.equal(costOf("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b"), "free");
  assert.equal(costOf("nvidia", "does-not-exist"), null);
});

// ---------------------------------------------------------------------------------------
// Fallback
// ---------------------------------------------------------------------------------------

test("the primary provider answers and no fallback is used", async () => {
  const sink = memorySink();
  const result = await generate(baseRequest, {
    env: ALL_KEYS,
    sink,
    adapters: { nvidia: healthy("primary") },
    retriesPerModel: 0,
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.provider, "nvidia");
  assert.equal(result.text, "primary");
  assert.equal(result.fallbackUsed, false);
  assert.equal(sink.entries.length, 1);
});

test("a broken primary key falls through to the next eligible provider", async () => {
  const sink = memorySink();
  const result = await generate(baseRequest, {
    env: ALL_KEYS,
    sink,
    // A 401 means the key or account is wrong: not retryable, but still worth falling back.
    adapters: { nvidia: failing("nvidia", "NVIDIA_API_KEY", 401), gemini: healthy("from-gemini") },
    retriesPerModel: 1,
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.provider, "gemini");
  assert.equal(result.fallbackUsed, true);
  // Exactly one attempt against the broken provider: a 401 is not retried.
  assert.equal(result.attempts.filter((attempt) => attempt.provider === "nvidia").length, 1);
  // Both attempts are recorded, so the failure is visible instead of silent.
  assert.equal(sink.entries.length, 2);
  assert.equal(sink.entries[0].ok, false);
});

test("a retryable failure is retried on the same model before moving on", async () => {
  let calls = 0;
  const flaky: ProviderAdapter = {
    id: "nvidia",
    keyEnv: "NVIDIA_API_KEY",
    call: async () => {
      calls += 1;
      return calls === 1
        ? { ok: false, status: 429, message: "rate limited", retryable: true }
        : { ok: true, text: "second try", finishReason: "stop" };
    },
  };
  const result = await generate(baseRequest, {
    env: envWith({ NVIDIA_API_KEY: "k" }),
    sink: memorySink(),
    adapters: { nvidia: flaky },
    retriesPerModel: 1,
    maxAttempts: 2,
  });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.text, "second try");
  assert.equal(result.attempts.length, 2);
});

test("with every provider down the result says so and charges nothing", async () => {
  const sink = memorySink();
  const result = await generate(baseRequest, {
    env: ALL_KEYS,
    sink,
    adapters: {
      nvidia: failing("nvidia", "NVIDIA_API_KEY", 503, true),
      gemini: failing("gemini", "GEMINI_API_KEY", 503, true),
      openrouter: failing("openrouter", "OPENROUTER_API_KEY", 503, true),
    },
    retriesPerModel: 0,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "all_unavailable");
  assert.match(result.message, /Nothing was charged/);
  // Every attempt is recorded, so the control panel can show why.
  assert.ok(result.attempts.length >= 3);
});

test("no configured provider is reported as such instead of as an outage", async () => {
  const result = await generate(baseRequest, { env: {} as NodeJS.ProcessEnv, sink: memorySink() });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "no_eligible_model");
  assert.match(result.message, /No AI provider is configured/);
  assert.deepEqual(result.attempts, []);
});

test("a provider with no key is never attempted", async () => {
  // Gemini has no key here, so even though it is free and eligible for the task, the
  // gateway must not spend an attempt on it.
  assert.deepEqual(availableProviders(envWith({ NVIDIA_API_KEY: "k" })), ["nvidia"]);
});

// ---------------------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------------------

test("a task over its daily limit is refused before any provider is contacted", async () => {
  const sink = memorySink({ conversation: DEFAULT_BUDGETS.daily.conversation });
  const result = await generate(baseRequest, { env: ALL_KEYS, sink, adapters: { nvidia: healthy() } });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "budget_exhausted");
  assert.match(result.message, /daily limit/);
  // Nothing was sent.
  assert.deepEqual(result.attempts, []);
  assert.equal(sink.entries.length, 0);
});

test("a task under its limit proceeds", async () => {
  const decision = await checkBudget("conversation", memorySink({ conversation: 1 }));
  assert.equal(decision.allowed, true);
});

test("the per-minute limit trips on a tight loop", async () => {
  const sink = memorySink();
  const now = () => new Date("2026-12-06T10:00:00Z");
  // Six quick calls against a limit of three.
  for (let i = 0; i < 3; i += 1) {
    await generate(baseRequest, { env: ALL_KEYS, sink, adapters: { nvidia: healthy() }, now });
  }
  const decision = await checkBudget("briefing", sink, { daily: {}, perMinute: { briefing: 1 } }, now);
  assert.equal(decision.allowed, true, "a different task has its own window");
  const same = await checkBudget("conversation", sink, { daily: {}, perMinute: { conversation: 3 } }, now);
  assert.equal(same.allowed, false);
  if (same.allowed) return;
  assert.match(same.reason, /last minute/);
});

test("a sink that cannot measure the minute window does not block the call", async () => {
  // The production sink answers counts only; a missing measurement must not refuse.
  const decision = await checkBudget("conversation", { record: () => undefined, countToday: () => 0 });
  assert.equal(decision.allowed, true);
});

// ---------------------------------------------------------------------------------------
// Request shape
// ---------------------------------------------------------------------------------------

test("JSON mode is only requested for models that advertise it", async () => {
  const calls: Array<{ model: string; json: boolean }> = [];
  const spy: ProviderAdapter = {
    id: "openrouter",
    keyEnv: "OPENROUTER_API_KEY",
    call: async (input) => {
      calls.push({ model: input.model, json: input.json });
      return { ok: true, text: "{}", finishReason: "stop" };
    },
  };
  await generate(
    { ...baseRequest, task: "translation", json: true },
    {
      env: envWith({ OPENROUTER_API_KEY: "k" }),
      sink: memorySink(),
      adapters: { openrouter: spy },
    },
  );
  // openrouter/free is advertised with jsonMode false, so the flag is not sent.
  assert.deepEqual(calls, [{ model: "openrouter/free", json: false }]);
});

test("an empty message list is rejected without contacting anything", async () => {
  const result = await generate({ ...baseRequest, messages: [] }, { env: ALL_KEYS, sink: memorySink() });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "invalid_output");
});

test("per-task token ceilings differ, so a classifier is not given a briefing budget", async () => {
  const seen: number[] = [];
  const spy: ProviderAdapter = {
    id: "nvidia",
    keyEnv: "NVIDIA_API_KEY",
    call: async (input) => {
      seen.push(input.maxTokens);
      return { ok: true, text: "x", finishReason: "stop" };
    },
  };
  await generate(
    { ...baseRequest, task: "classification" },
    { env: envWith({ NVIDIA_API_KEY: "k" }), adapters: { nvidia: spy } },
  );
  await generate(
    { ...baseRequest, task: "briefing" },
    { env: envWith({ NVIDIA_API_KEY: "k" }), adapters: { nvidia: spy } },
  );
  assert.equal(seen[0], 120);
  assert.equal(seen[1], 1800);
});

// ---------------------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------------------

test("the health check reports an unconfigured provider without calling it", async () => {
  const results = await checkProviders({ env: envWith({ NVIDIA_API_KEY: "k" }), adapters: { nvidia: healthy() } });
  const nvidia = results.find((result) => result.provider === "nvidia");
  const gemini = results.find((result) => result.provider === "gemini");
  assert.equal(nvidia?.configured, true);
  assert.equal(nvidia?.reachable, true);
  assert.equal(gemini?.configured, false);
  assert.match(gemini?.detail ?? "", /GEMINI_API_KEY is not set/);
});
