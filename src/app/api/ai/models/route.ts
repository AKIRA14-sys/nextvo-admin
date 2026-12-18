import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  buildModelPanel,
  MODEL_SETTINGS_KEY,
  parseModelChoice,
  parseModelRow,
  type ModelChoice,
} from "@/lib/ai-model-panel";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { availableProviders, generate } from "@/lib/server/ai/gateway";
import { isEligible, MODELS, paidModelsAllowed } from "@/lib/server/ai/registry";
import { AI_TASKS } from "@/lib/server/ai/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/**
 * Model & provider control panel (G4).
 *
 * GET  — the catalogue with honest per-row state: configured (boolean only — never a
 *        key), free/paid, enabled/disabled with the registry's own reason, and which
 *        row is the saved preference / last-known-good.
 * POST — {"action":"test"|"save"|"revert", provider?, id?}. Every action runs one real
 *        completion against exactly the chosen model (single attempt, no fallback), so
 *        a green result means THAT model answered. "save" and "revert" persist only
 *        after a green result — a failed test leaves the last-known-good in place.
 *        Each persisted change is recorded in nextvo_zenitsu_audit.
 */

const bodySchema = z.object({
  action: z.enum(["test", "save", "revert"]),
  provider: z.string().max(40).optional(),
  id: z.string().max(200).optional(),
  /** The task the test actually exercises. Defaults to conversation — the task chats
   * and calls run — because testing any lighter task proved nothing about the one that
   * matters (the defect where a classification-green model was saved and then ignored). */
  task: z.string().max(30).optional(),
  /** Strict mode flag written alongside a save. */
  strict: z.boolean().optional(),
  /** Optional playground message for a test (replaces the one-word ping). */
  message: z.string().max(500).optional(),
});

type SettingsRowValue = {
  preferred: ModelChoice | null;
  lastKnownGood: ModelChoice | null;
  strict: boolean;
  updatedAt?: string;
};

async function readModelRow(
  supabase: NonNullable<Awaited<ReturnType<typeof getSupabaseServerClient>>>,
): Promise<SettingsRowValue> {
  try {
    const { data } = await supabase
      .from("nextvo_store_settings")
      .select("value")
      .eq("key", MODEL_SETTINGS_KEY)
      .maybeSingle();
    const value = data ? (data as { value: unknown }).value : null;
    return parseModelRow(value);
  } catch {
    return { preferred: null, lastKnownGood: null, strict: false };
  }
}

async function writeModelRow(
  supabase: NonNullable<Awaited<ReturnType<typeof getSupabaseServerClient>>>,
  value: SettingsRowValue,
): Promise<string | null> {
  const { error } = await supabase.from("nextvo_store_settings").upsert({
    key: MODEL_SETTINGS_KEY,
    value: { ...value, updatedAt: new Date().toISOString() },
    updated_at: new Date().toISOString(),
  });
  return error ? error.message : null;
}

async function audit(
  supabase: NonNullable<Awaited<ReturnType<typeof getSupabaseServerClient>>>,
  userId: string,
  outcome: "succeeded" | "failed",
  detail: Record<string, unknown>,
): Promise<string | null> {
  const { error } = await supabase.from("nextvo_zenitsu_audit").insert({
    actor_id: userId,
    actor_kind: "owner",
    operation: "model_switch",
    target_table: "nextvo_store_settings",
    outcome,
    // JSON of the choice and outcome only — never a key, never env.
    detail: JSON.stringify(detail),
  });
  return error ? error.message : null;
}

export async function GET() {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured." }, 503);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ error: "Administrator access required." }, 403);

  const env = process.env;
  const row = await readModelRow(supabase);
  const panel = buildModelPanel({
    available: availableProviders(env),
    allowPaid: paidModelsAllowed(env),
    preferred: row.preferred,
    lastKnownGood: row.lastKnownGood,
    models: MODELS,
  });
  return json(panel);
}

export async function POST(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured." }, 503);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ error: "Administrator access required." }, 403);

  let parsedBody: unknown;
  try {
    parsedBody = await request.json();
  } catch {
    return json({ error: "The request body must be JSON." }, 400);
  }
  const parsed = bodySchema.safeParse(parsedBody);
  if (!parsed.success) return json({ error: "action must be test, save or revert." }, 400);

  const env = process.env;
  const allowPaid = paidModelsAllowed(env);
  const available = availableProviders(env);
  const row = await readModelRow(supabase);

  // Resolve the model this action is about.
  let choice: ModelChoice | null;
  if (parsed.data.action === "revert") {
    choice = row.lastKnownGood;
    if (!choice) return json({ error: "There is no last-known-good model to revert to yet." }, 400);
  } else {
    choice = parseModelChoice({ provider: parsed.data.provider, id: parsed.data.id });
    if (!choice) return json({ error: "provider and id must name a model." }, 400);
  }

  const panel = buildModelPanel({
    available,
    allowPaid,
    preferred: row.preferred,
    lastKnownGood: row.lastKnownGood,
    models: MODELS,
  });
  const target = panel.rows.find((candidate) => candidate.provider === choice!.provider && candidate.id === choice!.id);
  if (!target) return json({ error: "That model is not in the registry." }, 400);
  if (!target.selectable) return json({ error: target.unavailableReason ?? "That model cannot be used." }, 400);

  // Exactly one real completion against exactly this model: single attempt, no chain,
  // so a green result is proof about THIS model and not about whichever fallback ran.
  const spec = MODELS.find((model) => model.provider === choice!.provider && model.id === choice!.id)!;
  const eligibilityInput = {
    providerAvailable: (provider: string) => available.includes(provider as (typeof available)[number]),
    allowPaid,
  };
  const supportedTasks = Object.fromEntries(
    (AI_TASKS as readonly string[]).map((taskName) => [
      taskName,
      isEligible(spec, { ...eligibilityInput, task: taskName as (typeof AI_TASKS)[number] }),
    ]),
  ) as Record<string, boolean>;

  let task: (typeof AI_TASKS)[number] = "conversation";
  if (parsed.data.task !== undefined) {
    if (!(AI_TASKS as readonly string[]).includes(parsed.data.task)) {
      return json({ error: `task must be one of: ${AI_TASKS.join(", ")}.` }, 400);
    }
    task = parsed.data.task as (typeof AI_TASKS)[number];
  }

  if (!supportedTasks[task]) {
    const eligibleFor = (AI_TASKS as readonly string[]).filter((name) => supportedTasks[name]).join(", ");
    return json(
      {
        error: `That model is not eligible for the "${task}" task right now, so testing it would prove nothing about how Zenitsu actually runs.${eligibleFor ? ` It is eligible for: ${eligibleFor}.` : ""}`,
        task,
        supportedTasks,
      },
      400,
    );
  }

  // Saving the PRIMARY preference requires conversation eligibility: the gateway only
  // honours the preference on chat and call turns, so a model that cannot converse would
  // be saved and then silently ignored — the confirmed defect this gate exists to stop.
  if (parsed.data.action === "save" && !supportedTasks.conversation) {
    const eligibleFor = (AI_TASKS as readonly string[]).filter((name) => supportedTasks[name]).join(", ");
    return json(
      {
        error: `That model cannot be Zenitsu's primary model: it is not eligible for the "conversation" task, so every chat and call would ignore it and fall back anyway.${eligibleFor ? ` It is eligible for: ${eligibleFor}.` : ""} Choose a conversation-capable model, or assign it to a narrower role once role assignment is available.`,
        task,
        supportedTasks,
      },
      400,
    );
  }

  const startedAt = Date.now();
  const result = await generate(
    {
      task,
      agent: "zenitsu",
      messages: [
        {
          role: "user",
          content: parsed.data.message?.trim() || "Reply with the single word: ok.",
        },
      ],
      maxTokens: parsed.data.message?.trim() ? 400 : 16,
      temperature: 0,
      timeoutMs: 20_000,
      forceModel: choice,
    },
    { maxAttempts: 1, retriesPerModel: 0 },
  );
  const latencyMs = Date.now() - startedAt;
  const answeredByChosen =
    result.ok && result.attempts.length > 0
      ? result.attempts[0].provider === choice.provider && result.attempts[0].model === choice.id
      : false;

  if (!answeredByChosen) {
    const failure = result.ok ? "fallback_model_answered" : (result.failure ?? "provider_error");
    const auditError = await audit(supabase, user.id, "failed", {
      action: parsed.data.action,
      provider: choice.provider,
      id: choice.id,
      failure,
      latencyMs,
    });
    return json(
      {
        ok: false,
        saved: false,
        error: result.ok
          ? "The chosen model did not answer; no other model was substituted."
          : (result.message ?? "The test call failed."),
        failure,
        latencyMs,
        auditError,
        task,
        supportedTasks,
      },
      200,
    );
  }

  if (parsed.data.action === "test") {
    return json({
      ok: true,
      saved: false,
      tested: choice,
      latencyMs,
      task,
      supportedTasks,
      // A short excerpt of what THIS model said — proof for the playground, capped so
      // a test reply can never flood the response.
      replyText: "text" in result ? result.text.slice(0, 400) : "",
    });
  }

  // save / revert — only reached after a green result about the chosen model.
  const previous = row.preferred;
  const next: SettingsRowValue =
    parsed.data.action === "save"
      ? { preferred: choice, lastKnownGood: choice, strict: parsed.data.strict ?? row.strict }
      : { preferred: choice, lastKnownGood: row.lastKnownGood, strict: row.strict };
  const writeError = await writeModelRow(supabase, next);
  if (writeError) {
    await audit(supabase, user.id, "failed", {
      action: parsed.data.action,
      provider: choice.provider,
      id: choice.id,
      failure: "settings_write_failed",
    });
    return json({ ok: false, saved: false, error: `The preference could not be saved: ${writeError}` }, 500);
  }
  const auditError = await audit(supabase, user.id, "succeeded", {
    action: parsed.data.action,
    from: previous,
    to: choice,
    latencyMs,
  });
  return json({ ok: true, saved: true, tested: choice, previous, latencyMs, auditError, task, supportedTasks });
}
