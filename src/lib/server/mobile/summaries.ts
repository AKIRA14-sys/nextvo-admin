import type { SupabaseClient } from "@supabase/supabase-js";
import { generate, type GatewayOptions } from "@/lib/server/ai/gateway";
import { supabaseSink } from "@/lib/server/ai/usage";
import { extractJsonObject } from "@/lib/server/nvidia";
import { formatLagos } from "@/lib/lagos-time";
import { ZENITSU_ANALYSIS_TASK, ZENITSU_SUMMARY_PROMPT } from "@/lib/server/zenitsu/agent";

/**
 * Call summaries: a short recap and follow-ups stored once a call has ended.
 *
 * The summary is written by the same gateway, with the same prompt layers and the same
 * daily budget, as every other Zenitsu surface — it is a report about a call, not a
 * second assistant and not a local heuristic. The route calls this only when the app
 * asks (opening a finished call, or right after hanging up), and the database enforces
 * one summary per call with `nextvo_call_summary_save`.
 *
 * Two honesty properties:
 *
 * 1. **The transcript is the only source.** The model receives the call's own turns and
 *    the integrity rules; it is told not to add figures or actions that are not there.
 * 2. **A failure is a failure, not an empty summary.** If the gateway has no eligible
 *    provider, the call's status reports the failure and no row is written, so "no
 *    summary" never looks like "the call was empty".
 */

export const SUMMARY_MIN_TURNS = 1;
export const SUMMARY_MAX_TURNS = 120;
export const SUMMARY_MAX_TURN_CHARS = 1200;
export const MAX_FOLLOW_UPS = 5;

export type SummaryTurn = { role: string; content: string; seq?: number };

export type CallSummaryResult =
  | { ok: true; summary: string; followUps: string[]; provider: string; model: string }
  | { ok: false; failure: string; message: string };

/** The transcript lines the model sees: bounded by turn count and per-turn length. */
export function transcriptForSummary(turns: SummaryTurn[]): string {
  return turns
    .filter((turn) => typeof turn.content === "string" && turn.content.trim().length > 0)
    .slice(-SUMMARY_MAX_TURNS)
    .map(
      (turn) =>
        `${turn.role === "owner" ? "Owner" : "Zenitsu"}: ${turn.content.trim().slice(0, SUMMARY_MAX_TURN_CHARS)}`,
    )
    .join("\n");
}

/** Pure prompt builder, so the composition can be asserted without a provider. */
export function buildSummaryMessages(input: {
  turns: SummaryTurn[];
  startedAt?: string | null;
  endedAt?: string | null;
  ringReason?: string | null;
}): Array<{ role: "system" | "user"; content: string }> {
  const transcript = transcriptForSummary(input.turns);
  const header = [
    "Here is the transcript of a finished call.",
    input.startedAt ? `Started: ${formatLagos(new Date(input.startedAt))} (Africa/Lagos).` : null,
    input.endedAt ? `Ended: ${formatLagos(new Date(input.endedAt))} (Africa/Lagos).` : null,
    input.ringReason ? `The call was about: ${input.ringReason.slice(0, 200)}.` : null,
    "",
    transcript || "(The call ended before anything was said.)",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  return [
    { role: "system", content: ZENITSU_SUMMARY_PROMPT },
    { role: "user", content: header },
  ];
}

/** Turns the model's JSON object into validated summary + follow-ups. Null when unusable. */
export function parseSummaryReply(text: string): { summary: string; followUps: string[] } | null {
  const parsed = extractJsonObject(text) as Record<string, unknown> | null;
  if (!parsed) return null;

  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  if (!summary) return null;

  const rawFollowUps = Array.isArray(parsed.follow_ups) ? parsed.follow_ups : [];
  const followUps = rawFollowUps
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, MAX_FOLLOW_UPS)
    .map((item) => item.slice(0, 300));

  return { summary: summary.slice(0, 4000), followUps };
}

export type GenerateSummaryOptions = {
  turns: SummaryTurn[];
  startedAt?: string | null;
  endedAt?: string | null;
  ringReason?: string | null;
  gateway?: GatewayOptions;
};

/**
 * Asks the gateway for a summary of one finished call.
 *
 * `task: "analysis"` is deliberate: it is a factual answer drawn from supplied text, it
 * is on the same budget line as other one-off analyses, and it is a sensitive task so
 * the gateway keeps it on models vetted for business data.
 */
export async function generateCallSummary(options: GenerateSummaryOptions): Promise<CallSummaryResult> {
  if (options.turns.length < SUMMARY_MIN_TURNS) {
    return {
      ok: false,
      failure: "empty_transcript",
      message: "The call ended before anything was said, so there is nothing to summarise.",
    };
  }

  const messages = buildSummaryMessages(options);
  const result = await generate(
    {
      task: ZENITSU_ANALYSIS_TASK,
      agent: "zenitsu",
      messages,
      json: true,
      temperature: 0,
      maxTokens: 500,
    },
    options.gateway,
  );

  if (!result.ok) return { ok: false, failure: result.failure, message: result.message };

  const parsed = parseSummaryReply(result.text);
  if (!parsed) {
    return {
      ok: false,
      failure: "invalid_output",
      message: "The summary could not be read from the model's answer, so nothing was stored.",
    };
  }

  return {
    ok: true,
    summary: parsed.summary,
    followUps: parsed.followUps,
    provider: result.provider,
    model: result.model,
  };
}

export type EnsureSummaryResult =
  | { status: "existing"; summary: Record<string, unknown> }
  | { status: "created"; summary: Record<string, unknown> }
  | { status: "failed"; failure: string; message: string }
  | { status: "skipped"; message: string };

/**
 * Ensures a finished call has a summary, generating and saving it if it does not.
 *
 * Called with the signed-in admin's own Supabase client, so every read and the save run
 * as `auth.uid()` and the database enforces ownership. The summary is generated only for
 * a call that has ended and has turns; a live call is refused before any provider is
 * contacted, and an existing summary is returned without spending a provider call.
 */
export async function ensureCallSummary(
  supabase: SupabaseClient,
  callId: string,
  options: { gateway?: GatewayOptions; logger?: { error: (message: string) => void } } = {},
): Promise<EnsureSummaryResult> {
  const logger = options.logger ?? { error: (message: string) => console.error(message) };

  const { data: detail, error } = await supabase.rpc("nextvo_call_detail", { p_id: callId });
  if (error) {
    logger.error(`[mobile/summary] detail failed: ${error.message}`);
    return { status: "failed", failure: "read_failed", message: "The call could not be read." };
  }
  if (!detail) return { status: "skipped", message: "That call does not exist." };

  const record = detail as {
    session: { id: string; ended_at: string | null; started_at: string | null; ring_reason: string | null };
    turns: SummaryTurn[];
    summary: Record<string, unknown> | null;
  };

  if (record.summary) return { status: "existing", summary: record.summary };
  if (!record.session.ended_at) return { status: "skipped", message: "The call is still in progress." };
  if (record.turns.length === 0) {
    return { status: "skipped", message: "The call ended before anything was said." };
  }

  const generated = await generateCallSummary({
    turns: record.turns,
    startedAt: record.session.started_at,
    endedAt: record.session.ended_at,
    ringReason: record.session.ring_reason,
    gateway: options.gateway ?? { sink: supabaseSink(supabase as never) },
  });

  if (!generated.ok) return { status: "failed", failure: generated.failure, message: generated.message };

  const { data: saved, error: saveError } = await supabase.rpc("nextvo_call_summary_save", {
    p_session_id: callId,
    p_summary: generated.summary,
    p_follow_ups: generated.followUps,
    p_provider: generated.provider,
    p_model: generated.model,
  });

  if (saveError) {
    logger.error(`[mobile/summary] save failed: ${saveError.message}`);
    return { status: "failed", failure: "save_failed", message: "The summary could not be stored." };
  }

  return { status: "created", summary: (Array.isArray(saved) ? saved[0] : saved) as Record<string, unknown> };
}
