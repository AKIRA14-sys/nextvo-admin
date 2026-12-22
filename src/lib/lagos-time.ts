/**
 * The store's calendar, in one place.
 *
 * Every report, briefing and budget check means the same thing by "today": a Lagos
 * calendar day. Lagos is UTC+1 year round and observes no DST, which is why this can be
 * a fixed shift instead of a timezone database lookup. If the store ever moves, this is
 * the only line that changes.
 */

const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/** Midnight at the start of the current Lagos day, as an instant. */
export function lagosDayStart(now: Date = new Date()): Date {
  // Shift into Lagos local time, take the date, shift back.
  const lagosNow = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const localMidnight = Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate());
  return new Date(localMidnight - LAGOS_OFFSET_MS);
}

/** The half-open range [start, end) for the current Lagos day. */
export function lagosDayRange(now: Date = new Date()): { start: Date; end: Date } {
  const start = lagosDayStart(now);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

/** The hour of the Lagos day (0-23) for an instant — the briefing schedule's clock. */
export function lagosHourOf(now: Date = new Date()): number {
  const lagosNow = new Date(now.getTime() + LAGOS_OFFSET_MS);
  return lagosNow.getUTCHours();
}

/** Renders an instant as Lagos local time for display in a report header. */
export function formatLagos(instant: Date): string {
  return new Intl.DateTimeFormat("en-NG", {
    timeZone: "Africa/Lagos",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(instant);
}
