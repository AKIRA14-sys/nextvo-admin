/**
 * The briefing schedule, stated once.
 *
 * The cron expressions live in `vercel.json`: morning at 06:00 UTC (07:00 Lagos) and
 * evening at 19:00 UTC (20:00 Lagos). Lagos is UTC+1 with no DST, so these are fixed
 * local times. The app's Home screen shows "next scheduled briefing", and that answer
 * must be derived from the same two times rather than guessed in Kotlin — a second copy
 * of the schedule would drift the first time the cron changes.
 *
 * This reports the schedule, not a delivery promise. The deployment runs on a
 * once-daily cron plan, and the rules can suppress a run (disabled, quiet hours). A
 * briefing that is switched off is not "next"; it is reported as disabled so the app can
 * say so instead of showing a time that will not ring.
 */

export type BriefingKind = "morning" | "evening";

/** Local Lagos hours, matching vercel.json's UTC crons (UTC+1, no DST). */
export const BRIEFING_HOURS_LAGOS: Record<BriefingKind, number> = { morning: 7, evening: 20 };

/** The rule kinds that govern each briefing in `nextvo_notification_rules`. */
export const BRIEFING_RULE_KIND: Record<BriefingKind, string> = {
  morning: "morning_briefing",
  evening: "evening_briefing",
};

/**
 * Next occurrence of one Lagos-local hour, as a UTC Date.
 *
 * Lagos is UTC+1 year round, so the UTC hour is the Lagos hour minus one.
 */
export function nextLagosHour(now: Date, lagosHour: number): Date {
  const utcHour = (lagosHour - 1 + 24) % 24;
  const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), utcHour, 0, 0, 0));
  if (candidate.getTime() <= now.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate;
}

export type BriefingRule = { kind: string; enabled: boolean };

export type NextBriefing =
  | { enabled: true; kind: BriefingKind; at: string; label: string; disabled: BriefingKind[] }
  | { enabled: false; kind: BriefingKind; at: null; label: string; disabled: BriefingKind[] };

/**
 * The next briefing that is scheduled and switched on.
 *
 * A disabled rule is excluded from "next" rather than shown and then skipped at 07:00.
 * When both are on, whichever comes sooner wins; ties cannot happen because the two hours
 * differ.
 */
export function nextBriefing(now: Date, rules: BriefingRule[]): NextBriefing {
  const enabledFor = (kind: BriefingKind): boolean => {
    const rule = rules.find((entry) => entry.kind === BRIEFING_RULE_KIND[kind]);
    // No row means the schema default applies. Both briefing rows are seeded enabled by
    // the notifications migration, so absent means "not configured yet" = enabled.
    return rule ? rule.enabled !== false : true;
  };

  const disabled = (["morning", "evening"] as BriefingKind[]).filter((kind) => !enabledFor(kind));
  const candidates = (["morning", "evening"] as BriefingKind[])
    .filter((kind) => enabledFor(kind))
    .map((kind) => ({ kind, at: nextLagosHour(now, BRIEFING_HOURS_LAGOS[kind]) }))
    .sort((left, right) => left.at.getTime() - right.at.getTime());

  if (candidates.length === 0) {
    return {
      enabled: false,
      kind: "morning",
      at: null,
      label: "Morning and evening briefings are switched off.",
      disabled,
    };
  }

  const next = candidates[0];
  const label = `${next.kind === "morning" ? "Morning" : "Evening"} briefing`;
  return { enabled: true, kind: next.kind, at: next.at.toISOString(), label, disabled };
}
