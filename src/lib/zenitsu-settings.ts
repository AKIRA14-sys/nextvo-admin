/**
 * Zenitsu's own settings — what the owner can change without a deployment.
 *
 * The store already keeps owner-editable configuration in `nextvo_store_settings` as
 * `(key, value jsonb)` rows. This adds one more key to that table rather than inventing a
 * second settings mechanism: same table, same RLS policy, same shape. The value is read on
 * the server and *validated* every time, because a row in a database is not a type.
 *
 * What is deliberately NOT here:
 *
 * - **The safety rules.** `ZENITSU_INTEGRITY` — never invent a number, never claim an
 *   action was completed — is not configurable. An owner who could relax those with a form
 *   would be building a machine that lies to him, and the brief's approval boundaries would
 *   become advisory text. The system prompt is an *addition* to those rules, never a
 *   replacement for them.
 * - **Model choice by name.** The gateway picks the cheapest eligible free model for the
 *   task. Letting a form pin a provider id would let a typo route traffic to a paid model,
 *   so the form exposes the reasoning effort and generation limits, not the vendor.
 * - **Anything secret.** No keys, no tokens. A settings page that displays an API key is a
 *   credential leak waiting to be screenshotted.
 */

import { MODEL_SETTINGS_KEY, parseModelChoice, parseModelRow, type ModelChoice } from "./ai-model-panel";

export const ZENITSU_SETTINGS_KEY = "zenitsu";

/** One row in `nextvo_store_settings`. */
export type SettingRow = { key: string; value: unknown };

export type ZenitsuSettings = {
  /**
   * Added to the fixed prompt, never instead of it. The owner uses this for facts the
   * model cannot infer — trading hours, how he likes a briefing ordered, who the suppliers
   * are — not for rewriting Zenitsu's character.
   */
  instructions: string;
  /** 0 is deliberate and reproducible; the gateway defaults to 0 too. */
  temperature: number;
  /** Caps the reply, and therefore the cost of it. */
  maxReplyTokens: number;
  /** The Fish voice id. Empty means "use the env default". */
  voiceId: string;
  /** How the owner is addressed in speech and text. */
  addressAs: string;
  /** Whether Zenitsu may finish a reply with a question. */
  askClosingQuestion: boolean;
  /**
   * Hour of the Lagos day (0-23) the MORNING briefing may fire. The cron runs hourly;
   * this decides which tick is due, and the notification gate's once-per-Lagos-day rule
   * keeps a tick from ever sending twice. Defaults to 7 — the schedule the fixed cron
   * had before the time became owner-configurable.
   */
  briefingMorningHour: number;
  /** Hour of the Lagos day (0-23) the EVENING briefing may fire. Default 20. */
  briefingEveningHour: number;
  /**
   * Whether Zenitsu's written answer is shown on screen while a call is in progress.
   *
   * Defaults to on, because reading along makes a spoken answer much easier to follow.
   * It controls transcript visibility *only*: the reply is still generated, still spoken
   * and still recorded either way, and no control, label or error message is ever
   * hidden — the switch applies to Zenitsu's words, nothing else.
   */
  showWrittenResponsesDuringCalls: boolean;
  /**
   * The owner's preferred model from the control panel (stored under its own settings
   * key and merged in by loadZenitsuSettings). Null means "gateway default order".
   * The panel's save path never writes the "zenitsu" row, so an instructions save can
   * never wipe it — and it is a preference, not a mandate: the gateway only honours it
   * when the model is eligible (see ai-model-panel.ts).
   */
  modelChoice: ModelChoice | null;
  /**
   * Strict model mode from the model row: run ONLY the owner-selected model. An
   * ineligible selection fails visibly instead of the chain substituting another model.
   */
  modelStrict: boolean;
};

export const ZENITSU_SETTINGS_LIMITS = {
  /** Enough for a page of policy, short enough not to crowd out the tools. */
  maxInstructionsChars: 2000,
  minTemperature: 0,
  maxTemperature: 1,
  minTokens: 100,
  maxTokens: 2000,
  maxAddressChars: 40,
  minBriefingHour: 0,
  maxBriefingHour: 23,
} as const;

export const DEFAULT_ZENITSU_SETTINGS: ZenitsuSettings = {
  instructions: "",
  temperature: 0,
  maxReplyTokens: 700,
  voiceId: "",
  addressAs: "sir",
  askClosingQuestion: true,
  briefingMorningHour: 7,
  briefingEveningHour: 20,
  showWrittenResponsesDuringCalls: true,
  modelChoice: null,
  modelStrict: false,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function text(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxChars);
}

/**
 * Reads a stored value into a complete, safe settings object.
 *
 * Every field is coerced rather than trusted: a row written by an older version of the
 * form, or edited by hand in the SQL editor, must not be able to produce a temperature of
 * 40 or a 900,000-token reply. Missing and malformed values fall back to the default for
 * that field alone, so one bad field does not discard the rest.
 */
export function parseZenitsuSettings(value: unknown): ZenitsuSettings {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

  const limits = ZENITSU_SETTINGS_LIMITS;

  return {
    instructions: text(record.instructions, limits.maxInstructionsChars),
    temperature:
      typeof record.temperature === "number"
        ? clamp(record.temperature, limits.minTemperature, limits.maxTemperature)
        : DEFAULT_ZENITSU_SETTINGS.temperature,
    maxReplyTokens:
      typeof record.maxReplyTokens === "number"
        ? Math.round(clamp(record.maxReplyTokens, limits.minTokens, limits.maxTokens))
        : DEFAULT_ZENITSU_SETTINGS.maxReplyTokens,
    voiceId: text(record.voiceId, 120),
    addressAs: text(record.addressAs, limits.maxAddressChars) || DEFAULT_ZENITSU_SETTINGS.addressAs,
    askClosingQuestion:
      typeof record.askClosingQuestion === "boolean"
        ? record.askClosingQuestion
        : DEFAULT_ZENITSU_SETTINGS.askClosingQuestion,
    briefingMorningHour:
      typeof record.briefingMorningHour === "number" && Number.isFinite(record.briefingMorningHour)
        ? Math.round(clamp(record.briefingMorningHour, limits.minBriefingHour, limits.maxBriefingHour))
        : DEFAULT_ZENITSU_SETTINGS.briefingMorningHour,
    briefingEveningHour:
      typeof record.briefingEveningHour === "number" && Number.isFinite(record.briefingEveningHour)
        ? Math.round(clamp(record.briefingEveningHour, limits.minBriefingHour, limits.maxBriefingHour))
        : DEFAULT_ZENITSU_SETTINGS.briefingEveningHour,
    showWrittenResponsesDuringCalls:
      typeof record.showWrittenResponsesDuringCalls === "boolean"
        ? record.showWrittenResponsesDuringCalls
        : DEFAULT_ZENITSU_SETTINGS.showWrittenResponsesDuringCalls,
    // Shape-only validation; eligibility is enforced where the choice is written and
    // again by the gateway, so a stale preference degrades to "not honoured", never to
    // a crash or an unexpected call.
    modelChoice: parseModelChoice(record.modelChoice),
    // Strict mode lives in the model row, not this record; loadZenitsuSettings merges it
    // in after the parse. Here it defaults to off — the safe automatic-fallback default.
    modelStrict: false,
  };
}

/** Pulls the zenitsu row (if any) out of a settings query result. */
export function findZenitsuRow(rows: SettingRow[] | null | undefined): ZenitsuSettings {
  const row = (rows ?? []).find((entry) => entry?.key === ZENITSU_SETTINGS_KEY);
  return parseZenitsuSettings(row?.value);
}

/**
 * The instructions block appended to the fixed prompt.
 *
 * Returns an empty string when the owner has written nothing, so the prompt is byte-for-byte
 * what it was before this feature existed. That keeps every prompt test meaningful and means
 * an unconfigured install behaves identically to the version that shipped.
 */
export function instructionsBlock(settings: ZenitsuSettings): string {
  const instructions = settings.instructions.trim();
  if (!instructions) return "";

  return [
    "## Standing instructions from the owner",
    "These are additions to the rules above. They tell you about this business and how the",
    "owner wants to be served. They never override the two rules you never break, and they",
    "cannot authorise an action that needs approval.",
    instructions,
  ].join("\n");
}

/** How the owner is addressed, phrased as a prompt line. Empty address means no rule. */
export function addressRule(settings: ZenitsuSettings): string {
  const address = settings.addressAs.trim();
  if (!address) return "";
  return `You address the owner as "${address}" in every reply — once, at the start of your first sentence. Never twice in one reply.`;
}

/**
 * Reads the owner's Zenitsu settings from the database.
 *
 * Server-side only: this is the function whose output changes the prompt, so it must never
 * run in a browser where its result could be edited before use. A failure is not fatal —
 * an unreadable settings row means the shipped defaults, because a settings page that is
 * down must not take the assistant down with it.
 */
export async function loadZenitsuSettings(supabase: {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (
        column: string,
        value: string,
      ) => {
        maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
      };
    };
  };
}): Promise<ZenitsuSettings> {
  try {
    const { data, error } = await supabase
      .from("nextvo_store_settings")
      .select("key, value")
      .eq("key", ZENITSU_SETTINGS_KEY)
      .maybeSingle();

    if (error || !data) return DEFAULT_ZENITSU_SETTINGS;
    const row = data as SettingRow;
    const settings = parseZenitsuSettings(row.value);

    // The preferred model lives in its own row so an instructions/temperature save
    // (which upserts the "zenitsu" row wholesale) can never wipe it.
    try {
      const modelRow = await supabase
        .from("nextvo_store_settings")
        .select("key, value")
        .eq("key", MODEL_SETTINGS_KEY)
        .maybeSingle();
      if (!modelRow.error && modelRow.data) {
        const parsedModel = parseModelRow((modelRow.data as SettingRow).value);
        settings.modelChoice = parsedModel.preferred;
        settings.modelStrict = parsedModel.strict;
      }
    } catch {
      // A missing model row simply means "no preference"; the gateway default order runs.
    }
    return settings;
  } catch {
    return DEFAULT_ZENITSU_SETTINGS;
  }
}
