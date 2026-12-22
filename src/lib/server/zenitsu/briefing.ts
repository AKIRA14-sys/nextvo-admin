import { generate } from "@/lib/server/ai/gateway";
import type { AiFailure } from "@/lib/server/ai/types";
import type { UsageSink } from "@/lib/server/ai/usage";
import type { GatewayOptions } from "@/lib/server/ai/gateway";
import { formatLagos, lagosDayRange, lagosDayStart, lagosHourOf } from "@/lib/lagos-time";
import { BRIEFING_INSTRUCTIONS, ZENITSU_BRIEFING_TASK } from "./agent";
import { runTool, type ToolContext, type ToolResult } from "./tools";

/**
 * Morning and evening briefings.
 *
 * Deliberately not a conversation: there is no tool loop and no follow-up. The records
 * are read once, all of them, and a single pass writes the prose. A briefing that could
 * call tools would be able to spend four provider calls to produce a paragraph, and it
 * would still be reading the same data.
 *
 * Two properties matter more than the wording:
 *
 * 1. Every figure is read at generation time. Nothing is cached between briefings, so an
 *    evening briefing cannot report the morning's revenue.
 * 2. A failed read is passed through as unavailable rather than dropped. If revenue could
 *    not be read, the prompt says so, and the model is told not to estimate it.
 */

export type BriefingKind = "morning" | "evening";

export type BriefingTiming = {
  due: boolean;
  /** Whether the owner has this briefing enabled at all. */
  enabled: boolean;
  /** The Lagos hour the decision was made at — observability for the cron log. */
  lagosHour: number;
};

/**
 * Whether a briefing is due at this instant — the daily cron's gate.
 *
 * The cron fires once a day at the briefing's fixed time (07:00 / 20:00 Lagos — the
 * hosting plan allows each schedule only one run per day, so the hour is not
 * owner-configurable). `enabled` is the owner's on/off switch, read from
 * `nextvo_notification_rules` — the same rows the mobile settings screen and the SQL
 * delivery gate use, so there is exactly one switch per briefing. `force` (the
 * `?force=1` escape hatch, still behind CRON_SECRET) runs a briefing even when it is
 * switched off, for manual catch-up. Idempotence is NOT this function's job: the
 * notification gate's once-per-(kind, Lagos day) rule is what stops a second send on
 * the same day, whatever the clock does.
 */
export function isBriefingDue(enabled: boolean, now: Date = new Date(), force = false): BriefingTiming {
  return { due: force || enabled, enabled, lagosHour: lagosHourOf(now) };
}

/**
 * The window a briefing reports on.
 *
 * Morning reports the day that finished, because at 07:00 the current Lagos day has an
 * hour of data in it and "today so far" is a number nobody can act on. Evening reports
 * the day in progress, which by 20:00 is nearly complete and is what the owner wants
 * before closing.
 */
export function briefingWindow(kind: BriefingKind, now: Date): { start: Date; end: Date; label: string } {
  const { start: todayStart, end: todayEnd } = lagosDayRange(now);
  if (kind === "morning") {
    return {
      start: new Date(todayStart.getTime() - 24 * 60 * 60 * 1000),
      end: todayStart,
      label: `yesterday (${formatLagos(new Date(todayStart.getTime() - 1))} up to midnight)`,
    };
  }
  return { start: todayStart, end: todayEnd, label: `today so far (since ${formatLagos(todayStart)})` };
}

/** Which records a briefing reads. Every one is read on every run. */
const BRIEFING_TOOLS = [
  "revenue_summary",
  "order_status_breakdown",
  "orders_needing_attention",
  "low_stock_products",
  "customer_registrations",
  // Pre-orders are a running commitment: the briefing states their fulfilment state so
  // an owner reading only the briefing still learns about delays and arrivals.
  "preorder_fulfilment_overview",
] as const;

export type BriefingOptions = {
  /** Admin session or service-role client. RPCs re-check admin rights either way. */
  context: ToolContext;
  kind: BriefingKind;
  now?: Date;
  gateway?: GatewayOptions;
  sink?: UsageSink;
};

export type BriefingResult =
  | {
      ok: true;
      kind: BriefingKind;
      text: string;
      /** Stated under the briefing so no figure can be read without its timestamp. */
      header: string;
      toolResults: ToolResult[];
      unavailable: string[];
      provider: string;
      model: string;
    }
  | {
      ok: false;
      kind: BriefingKind;
      failure: AiFailure;
      message: string;
      toolResults: ToolResult[];
      unavailable: string[];
    };

/**
 * Gathers the figures and asks for one written pass.
 *
 * Exported separately from `generateBriefing` so the composition of the prompt can be
 * tested without a provider.
 */
export async function gatherBriefingData(
  context: ToolContext,
  window: { start: Date; end: Date },
): Promise<ToolResult[]> {
  const args = { start: window.start.toISOString(), end: window.end.toISOString() };
  const results: ToolResult[] = [];
  // Sequential rather than parallel: five queries against one Postgres instance do not
  // benefit from racing, and a burst of parallel RPCs is the kind of thing that trips a
  // connection limit on a small project.
  for (const tool of BRIEFING_TOOLS) {
    results.push(await runTool({ name: tool, args }, context));
  }
  return results;
}

/** Builds the single prompt. Pure, so it can be asserted in tests. */
export function buildBriefingMessages(input: {
  kind: BriefingKind;
  windowLabel: string;
  generatedAt: Date;
  toolResults: ToolResult[];
}): Array<{ role: "system" | "user"; content: string }> {
  const unavailable = input.toolResults.filter((result) => !result.data_available);

  const dataBlock = input.toolResults
    .map((result) => {
      const payload = {
        tool: result.tool,
        data_available: result.data_available,
        period: result.period,
        read_at: result.read_at,
        note: result.note,
        data: result.data,
      };
      return JSON.stringify(payload, null, 2);
    })
    .join("\n\n");

  const unavailableBlock =
    unavailable.length === 0
      ? "Every record listed below was read successfully."
      : [
          "These records could NOT be read: " + unavailable.map((result) => result.tool).join(", ") + ".",
          "Do not estimate or fill in any figure for them. Say plainly that the record was unavailable,",
          "and do not let their absence change the language you use about the figures that did load.",
        ].join(" ");

  return [
    { role: "system", content: `${BRIEFING_INSTRUCTIONS}\n\n${unavailableBlock}` },
    {
      role: "user",
      content: [
        `This is the ${input.kind} briefing.`,
        `It covers ${input.windowLabel}.`,
        `Generated at ${formatLagos(input.generatedAt)} (Africa/Lagos).`,
        "",
        "Tool data follows. Every figure you use must come from it.",
        "",
        dataBlock,
      ].join("\n"),
    },
  ];
}

export async function generateBriefing(options: BriefingOptions): Promise<BriefingResult> {
  const now = options.now ?? new Date();
  const window = briefingWindow(options.kind, now);
  const toolResults = await gatherBriefingData(options.context, window);
  const unavailable = toolResults.filter((result) => !result.data_available).map((result) => result.tool);

  const messages = buildBriefingMessages({
    kind: options.kind,
    windowLabel: window.label,
    generatedAt: now,
    toolResults,
  });

  // Temperature 0: a briefing is a report, not a piece of writing. The same records
  // should produce the same figures and the same conclusions every run.
  const result = await generate(
    { task: ZENITSU_BRIEFING_TASK, agent: "zenitsu", messages, temperature: 0, maxTokens: 1400 },
    { ...options.gateway, sink: options.sink ?? options.gateway?.sink },
  );

  if (!result.ok) {
    return {
      ok: false,
      kind: options.kind,
      failure: result.failure,
      message: result.message,
      toolResults,
      unavailable,
    };
  }

  // The header is assembled here rather than asked for in the prompt: a model that
  // forgets the timestamp would break the rule that every report states its period.
  const header = [
    `${options.kind === "morning" ? "Morning" : "Evening"} briefing`,
    window.label,
    `data read ${formatLagos(now)}`,
    `day started ${formatLagos(lagosDayStart(now))}`,
    unavailable.length ? `${unavailable.length} record(s) unavailable` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    ok: true,
    kind: options.kind,
    text: result.text.trim(),
    header,
    toolResults,
    unavailable,
    provider: result.provider,
    model: result.model,
  };
}

/** Plain-text form for WhatsApp, where bold markup renders as literal asterisks. */
export function briefingAsText(result: Extract<BriefingResult, { ok: true }>, storeName = "NEXTVO"): string {
  return [`*${storeName} — ${result.kind} briefing*`, result.header, "", result.text].join("\n");
}
