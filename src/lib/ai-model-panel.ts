import type { ModelSpec, ProviderId } from "@/lib/server/ai/types";

/**
 * The model & provider control-panel model (G4).
 *
 * Pure data and pure functions: the API route builds a panel from the live environment,
 * the settings page renders it, and the gateway reorders candidates by the owner's
 * saved preference. Nothing in this file can read or return an API key — providers are
 * reported as a boolean ("configured") and nothing more.
 *
 * The stored preference lives in its own settings row (`zenitsu/model`) so the existing
 * Zenitsu settings save path can never wipe it, and it is a *preference*, never a trap:
 * the gateway still walks the eligible free chain when the preferred model fails, and a
 * paid model stays unselectable unless NEXTVO_AI_ALLOW_PAID is exactly "true".
 */

/** Settings row key for the preferred-model JSON (separate from the "zenitsu" row). */
export const MODEL_SETTINGS_KEY = "zenitsu/model";

export type ModelChoice = { provider: ProviderId; id: string };

export type ModelPanelRow = {
  provider: ProviderId;
  id: string;
  label: string;
  cost: "free" | "paid";
  enabled: boolean;
  disabledReason: string | null;
  tasks: readonly string[];
  /** True when this deployment holds an API key for the provider. Never the key itself. */
  providerConfigured: boolean;
  /** True when the owner may pick this model right now (enabled + configured + cost gate). */
  selectable: boolean;
  /** Why the row cannot be selected, in the owner's words. Null when selectable. */
  unavailableReason: string | null;
  preferred: boolean;
  lastKnownGood: boolean;
};

export type ModelPanel = {
  allowPaid: boolean;
  preferred: ModelChoice | null;
  lastKnownGood: ModelChoice | null;
  rows: ModelPanelRow[];
};

const PROVIDERS: readonly ProviderId[] = ["nvidia", "openrouter", "gemini", "groq"];

/**
 * Shape-validates a stored or submitted model choice.
 *
 * Only the shape is checked here — existence in the catalogue and selectability are
 * checked by `buildModelPanel` at write time, so an old preference for a model that has
 * since been disabled still parses (the gateway's eligibility gate simply will not
 * honour it, which is the honest behaviour).
 */
export function parseModelChoice(value: unknown): ModelChoice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const provider = record.provider;
  const id = record.id;
  if (typeof provider !== "string" || !PROVIDERS.includes(provider as ProviderId)) return null;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) return null;
  return { provider: provider as ProviderId, id };
}

/** The stored shape of the model settings row: `{"preferred":…,"lastKnownGood":…}`. */
export type ModelRowValue = { preferred: ModelChoice | null; lastKnownGood: ModelChoice | null; strict: boolean };

export function parseModelRow(value: unknown): ModelRowValue {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    preferred: parseModelChoice(record.preferred),
    lastKnownGood: parseModelChoice(record.lastKnownGood),
    strict: record.strict === true,
  };
}

export function sameChoice(left: ModelChoice | null, right: ModelChoice | null): boolean {
  return Boolean(left && right && left.provider === right.provider && left.id === right.id);
}

export function buildModelPanel(input: {
  /** Providers with a non-empty key in the server environment. */
  available: readonly ProviderId[];
  allowPaid: boolean;
  preferred: ModelChoice | null;
  lastKnownGood: ModelChoice | null;
  models: readonly ModelSpec[];
}): ModelPanel {
  const rows: ModelPanelRow[] = input.models.map((model) => {
    const providerConfigured = input.available.includes(model.provider);
    let unavailableReason: string | null = null;
    if (!model.enabled) {
      unavailableReason = model.disabledReason ?? "This model is switched off in the registry.";
    } else if (!providerConfigured) {
      unavailableReason = `No API key is configured for ${model.provider} on this deployment.`;
    } else if (model.cost === "paid" && !input.allowPaid) {
      unavailableReason = 'Paid models are off until NEXTVO_AI_ALLOW_PAID is exactly "true".';
    }

    return {
      provider: model.provider,
      id: model.id,
      label: model.label,
      cost: model.cost,
      enabled: model.enabled,
      disabledReason: model.enabled ? null : (model.disabledReason ?? "Switched off in the registry."),
      tasks: model.tasks,
      providerConfigured,
      selectable: unavailableReason === null,
      unavailableReason,
      preferred: sameChoice(input.preferred, { provider: model.provider, id: model.id }),
      lastKnownGood: sameChoice(input.lastKnownGood, { provider: model.provider, id: model.id }),
    };
  });

  return { allowPaid: input.allowPaid, preferred: input.preferred, lastKnownGood: input.lastKnownGood, rows };
}

/**
 * Moves the owner's preferred model to the front of the eligible candidate list.
 *
 * A preference for a model that is not in the list (disabled, unconfigured, paid
 * without opt-in) is a no-op — the caller's eligibility gate already decided, and
 * silently substituting a *different* model while pretending the preference applied
 * would be the kind of quiet lie this codebase refuses to tell.
 */
export function preferModel(models: readonly ModelSpec[], choice: ModelChoice | null): ModelSpec[] {
  const list = [...models];
  if (!choice) return list;
  const index = list.findIndex((model) => model.provider === choice.provider && model.id === choice.id);
  if (index > 0) {
    const [picked] = list.splice(index, 1);
    list.unshift(picked);
  }
  return list;
}
