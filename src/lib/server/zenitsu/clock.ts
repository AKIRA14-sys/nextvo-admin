/**
 * The authoritative Africa/Lagos clock.
 *
 * A system prompt that says "you are in Africa/Lagos" is not a clock: the model still
 * answers "what time is it" from whatever timestamp (or stale training data) it has.
 * This module is the clock — computed from the server's own time on every turn, in the
 * business timezone, and injected into the prompt as trusted runtime context. The
 * `get_current_datetime` tool exposes the same values when the model wants to read them
 * explicitly.
 *
 * Nigeria has no daylight saving (the last observation ended in 1967), so Lagos is a
 * fixed UTC+1. That is asserted in the tests rather than assumed in arithmetic here:
 * every conversion goes through Intl with the IANA zone, never a hardcoded offset.
 */

export const LAGOS_TIMEZONE = "Africa/Lagos";

export type LagosClock = {
  /** `YYYY-MM-DD` in Lagos. */
  date: string;
  /** `HH:MM:SS` in 24-hour Lagos time. */
  time: string;
  /** Full English weekday, e.g. `Friday`. */
  day_of_week: string;
  timezone: typeof LAGOS_TIMEZONE;
  /** The instant itself: `YYYY-MM-DDTHH:MM:SSZ`. */
  utc_timestamp: string;
  /** Lagos local time with offset: `YYYY-MM-DDTHH:MM:SS+01:00`. */
  local_iso: string;
  /** Ready-to-read sentence for the prompt and the tool. */
  human_readable: string;
};

const partsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: LAGOS_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  weekday: "long",
});

function lagosParts(now: Date): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of partsFormatter.formatToParts(now)) {
    if (part.type !== "literal") out[part.type] = part.value;
  }
  return out;
}

/** Builds the clock for an instant (default: right now). Pure with respect to `now`. */
export function currentLagosClock(now: Date = new Date()): LagosClock {
  const parts = lagosParts(now);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}:${parts.second}`;
  const utc = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  // Intl does not emit the offset; Lagos is fixed UTC+1, derived here from the zone
  // itself by comparing the wall clock against UTC for this instant.
  const lagosAsUtcMs = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  // Wall clock minus instant = the zone's offset (ms rounding absorbed by Math.round).
  const offsetMinutes = Math.round((lagosAsUtcMs - now.getTime()) / 60000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  const localIso = `${date}T${time}${offset}`;

  const hour = Number(parts.hour);
  const partOfDay = hour < 12 ? "morning" : hour < 17 ? "afternoon" : hour < 21 ? "evening" : "night";

  return {
    date,
    time,
    day_of_week: parts.weekday ?? "",
    timezone: LAGOS_TIMEZONE,
    utc_timestamp: utc,
    local_iso: localIso,
    human_readable: `${parts.weekday}, ${date} at ${time} (${partOfDay}) ${LAGOS_TIMEZONE} [${localIso}]`,
  };
}

/**
 * The prompt block injected into every turn — rebuilt from a fresh `now` each time, so
 * a model change, a long conversation or a cached prompt can never freeze the clock.
 */
export function clockPromptBlock(now: Date): string {
  const clock = currentLagosClock(now);
  return [
    `Authoritative current date and time (server clock, refreshed for this turn): ${clock.human_readable}.`,
    `Date: ${clock.date}. Time: ${clock.time}. Day: ${clock.day_of_week}. Timezone: ${clock.timezone}. UTC: ${clock.utc_timestamp}.`,
    "This timestamp is the single source of truth for every date/time answer: 'what time is it', 'what is today', 'what day is it', morning/afternoon/evening, tomorrow, yesterday, and days until a future date. Never compute these from memory, from the conversation, or from a previous turn — and never invent a time.",
  ].join("\n");
}
