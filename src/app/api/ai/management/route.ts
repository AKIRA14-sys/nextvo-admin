import { NextResponse } from "next/server";
import { parseModelRow, MODEL_SETTINGS_KEY, type ModelChoice } from "@/lib/ai-model-panel";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { availableProviders } from "@/lib/server/ai/gateway";
import { isEligible, modelsForProvider, paidModelsAllowed } from "@/lib/server/ai/registry";
import { AI_TASKS, type ProviderId } from "@/lib/server/ai/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/ai/management — the read model behind the AI Management control centre.
 *
 * Everything here is derived from REAL configuration: which API keys exist (as a
 * boolean only — no key value, prefix or length ever leaves this server), which models
 * the registry actually holds, and per-model eligibility computed with the same
 * `isEligible` the gateway uses, for every task. A provider is "connected" only when a
 * key is present AND at least one model is runnable right now — never because an
 * adapter class exists. An error state is deliberately absent from the status set
 * until a live failing check exists to justify it; the four states below are the ones
 * the configuration can honestly prove.
 */

const PROVIDER_LABELS: Record<ProviderId, string> = {
  nvidia: "NVIDIA",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  groq: "Groq",
};

const PROVIDER_ORDER: readonly ProviderId[] = ["nvidia", "gemini", "openrouter", "groq"];

export async function GET() {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) {
    return NextResponse.json({ error: "Administrator access required." }, { status: 403 });
  }

  const env = process.env;
  const available = availableProviders(env);
  const allowPaid = paidModelsAllowed(env);

  const providers = PROVIDER_ORDER.map((id) => {
    const models = modelsForProvider(id).map((model) => ({
      id: model.id,
      label: model.label,
      cost: model.cost,
      enabled: model.enabled,
      tasks: Object.fromEntries(
        AI_TASKS.map((task) => [
          task,
          isEligible(model, { providerAvailable: (provider) => available.includes(provider), allowPaid, task }),
        ]),
      ) as Record<string, boolean>,
    }));
    const hasKey = available.includes(id);
    const enabledCount = models.filter((model) => model.enabled).length;
    const anyRunnable = models.some((model) => Object.values(model.tasks).some(Boolean));
    const status = !hasKey
      ? "missing_config"
      : enabledCount === 0
        ? "disabled"
        : !anyRunnable
          ? "unavailable"
          : "connected";
    return { id, label: PROVIDER_LABELS[id], status, hasKey, models };
  });

  let assignment: { preferred: ModelChoice | null; lastKnownGood: ModelChoice | null; strict: boolean } = {
    preferred: null,
    lastKnownGood: null,
    strict: false,
  };
  try {
    const { data } = await supabase
      .from("nextvo_store_settings")
      .select("value")
      .eq("key", MODEL_SETTINGS_KEY)
      .maybeSingle();
    const parsed = parseModelRow(data ? (data as { value: unknown }).value : null);
    assignment = { preferred: parsed.preferred, lastKnownGood: parsed.lastKnownGood, strict: parsed.strict };
  } catch {
    // No row yet: the defaults above are the truth (no preference, automatic fallback).
  }

  return NextResponse.json({
    providers,
    assignment,
    allowPaid,
    tasks: AI_TASKS,
    note: "connected means an API key is configured server-side and at least one model is runnable right now. Key values never leave this server.",
  });
}
