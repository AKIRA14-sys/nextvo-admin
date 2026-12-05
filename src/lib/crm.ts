/**
 * CRM follow-up helpers: notes and snooze on orders.
 *
 * Kept pure and free of Date.now() so "is this due?" is decided by an explicit `now`,
 * which is what makes it testable and what keeps a page re-render from changing the
 * answer mid-paint.
 */

export const MAX_NOTE_LENGTH = 500;

export type FollowUpState = "none" | "overdue" | "today" | "upcoming";

/** Trims and bounds a note. Returns null for an empty note so it clears the column. */
export function normalizeNote(input: string | null | undefined): string | null {
  const trimmed = (input ?? "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_NOTE_LENGTH);
}

/**
 * Parses a `datetime-local` value from the browser as local wall-clock time. Passing the
 * string straight to Postgres would treat it as UTC and shift the reminder by the
 * operator's offset — in Lagos, by a whole hour.
 */
export function parseLocalDateTime(input: string | null | undefined, now = new Date()): Date | null {
  const value = (input ?? "").trim();
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) {
    const fallback = new Date(value);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }
  const [, year, month, day, hour, minute, second = "0"] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (Number.isNaN(date.getTime())) return null;
  // A past date is a data-entry mistake, not a reminder; ignore it rather than
  // creating an instantly-overdue entry that looks like a bug.
  return date.getTime() < now.getTime() ? null : date;
}

/** Formats a Date for the value of an <input type="datetime-local"> in local time. */
export function toLocalInputValue(date: Date | null): string {
  if (!date || Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

export function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

export function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function followUpState(followUpAt: string | Date | null | undefined, now = new Date()): FollowUpState {
  if (!followUpAt) return "none";
  const date = followUpAt instanceof Date ? followUpAt : new Date(followUpAt);
  if (Number.isNaN(date.getTime())) return "none";
  if (isSameDay(date, now)) return "today";
  return date.getTime() < startOfDay(now).getTime() ? "overdue" : "upcoming";
}

/** Orders needing attention: overdue first, then today, then upcoming. */
export function followUpRank(state: FollowUpState): number {
  return { overdue: 0, today: 1, upcoming: 2, none: 3 }[state];
}

export function describeFollowUp(state: FollowUpState, followUpAt: string | Date | null | undefined): string {
  const date = followUpAt ? (followUpAt instanceof Date ? followUpAt : new Date(followUpAt)) : null;
  const when =
    date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "";
  switch (state) {
    case "overdue":
      return `Follow up overdue (${when})`;
    case "today":
      return "Follow up today";
    case "upcoming":
      return `Follow up ${when}`;
    default:
      return "";
  }
}

export type NudgeDraft = { template: string; message: string; recipient: string | null; blocked: string | null };

/** Reasons a nudge cannot be sent, surfaced before the request rather than after. */
export function nudgeBlocker(customerPhone: string | null | undefined, configured: boolean): string | null {
  if (!configured) return "WhatsApp is not configured on the server. Nothing will be sent.";
  if (!(customerPhone ?? "").trim()) return "This order has no customer phone number.";
  return null;
}
