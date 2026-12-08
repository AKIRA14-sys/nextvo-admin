/**
 * Dates an AI produced, checked before they reach a query.
 *
 * The model is asked for ISO dates and mostly returns them, but "last Tuesday" or a
 * date it invented are both possible. The previous behaviour was to fall back to the
 * default silently, which is the dangerous option: the owner asks "revenue last Tuesday",
 * the model sends `"last tuesday"`, the parser fails, the tool quietly reports *today*
 * instead, and the answer looks right while being about a different day entirely.
 *
 * So parsing here fails loudly. A tool that cannot understand a date returns
 * `data_available: false` with the reason, and the model is instructed to relay that
 * rather than substitute a number.
 */

/** Longest range a single report may cover, so one question cannot scan the whole ledger. */
export const MAX_RANGE_DAYS = 400;

export type ParsedRange = { ok: true; start: Date; end: Date; asOf: Date } | { ok: false; reason: string };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses one end of a requested range.
 *
 * Two forms are accepted, because the model produces both:
 *
 * - `2026-12-04` — a calendar date in Lagos. `end` is exclusive, so a single requested
 *   day is the half-open range [00:00, next 00:00).
 * - a full ISO timestamp — used exactly as given, for callers that already resolved an
 *   instant.
 *
 * Anything else is rejected. Deliberately no `new Date(string)` free-for-all: that
 * accepts "Tue" and "12/04/2026" and guesses the rest.
 */
export function parseBoundary(value: unknown, edge: "start" | "end"): Date | null | "invalid" {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return "invalid";
  const text = value.trim();
  if (!text) return null;

  if (DATE_ONLY.test(text)) {
    const [year, month, day] = text.split("-").map(Number);
    const midnightLagos = new Date(Date.UTC(year, month - 1, day) - 60 * 60 * 1000);
    // Reject 2026-02-31, which Date would silently roll forward to March.
    const backInLagos = new Date(midnightLagos.getTime() + 60 * 60 * 1000);
    if (
      backInLagos.getUTCFullYear() !== year ||
      backInLagos.getUTCMonth() !== month - 1 ||
      backInLagos.getUTCDate() !== day
    ) {
      return "invalid";
    }
    // An exclusive end for a calendar date is the following midnight; for a start it is
    // that day's midnight.
    return edge === "end" ? new Date(midnightLagos.getTime() + 24 * 60 * 60 * 1000) : midnightLagos;
  }

  // ISO timestamps only. The `T` is required so that loose dates do not slip through.
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return "invalid";
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? "invalid" : parsed;
}

/**
 * Resolves a requested range, or explains why it cannot be resolved.
 *
 * Both ends may be omitted, in which case `defaults` applies. One end may be given
 * alone: a start without an end runs to the end of the default day, and an end without a
 * start covers the default window ending there.
 */
export function parseRange(
  args: { start?: unknown; end?: unknown },
  defaults: { start: Date; end: Date; asOf: Date },
): ParsedRange {
  const start = parseBoundary(args.start, "start");
  const end = parseBoundary(args.end, "end");

  if (start === "invalid")
    return { ok: false, reason: `Could not understand the start date ${JSON.stringify(args.start)}. Use YYYY-MM-DD.` };
  if (end === "invalid")
    return { ok: false, reason: `Could not understand the end date ${JSON.stringify(args.end)}. Use YYYY-MM-DD.` };

  const resolvedStart = start ?? defaults.start;
  const resolvedEnd = end ?? (start ? new Date((start as Date).getTime() + 24 * 60 * 60 * 1000) : defaults.end);

  if (resolvedEnd.getTime() <= resolvedStart.getTime()) {
    return { ok: false, reason: "The end date must be after the start date." };
  }
  const days = (resolvedEnd.getTime() - resolvedStart.getTime()) / (24 * 60 * 60 * 1000);
  if (days > MAX_RANGE_DAYS) {
    return { ok: false, reason: `That range is ${Math.round(days)} days. Ask for ${MAX_RANGE_DAYS} days or fewer.` };
  }

  return { ok: true, start: resolvedStart, end: resolvedEnd, asOf: defaults.asOf };
}

/** True when the resolved range ends in the future, which makes it a partial period. */
export function isForwardLooking(end: Date, now: Date): boolean {
  return end.getTime() > now.getTime();
}
