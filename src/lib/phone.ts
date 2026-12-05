/**
 * Phone formatting shared by the browser and the server.
 *
 * Lives outside `src/lib/server/` because the Admin shows the operator exactly which
 * number a WhatsApp nudge will reach before anything is sent.
 */

/**
 * Meta requires E.164 without punctuation. Nigerian numbers are routinely stored as
 * `0803...`, which is the international prefix with the trunk zero removed.
 */
export function normalizePhone(raw: string | null | undefined, defaultCountryCode = "234"): string | null {
  if (!raw) return null;
  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (!/^\d+$/.test(digits)) return null;
  if (digits.startsWith("0")) digits = defaultCountryCode + digits.slice(1);
  // Local numbers without a leading zero (803...) are common too.
  else if (digits.length === 10 && digits.startsWith("8")) digits = defaultCountryCode + digits;
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

/** Logs and UI hints must never print a full customer phone number. */
export function maskPhone(phone: string): string {
  return phone.length <= 4 ? "***" : `${phone.slice(0, 4)}${"*".repeat(phone.length - 6)}${phone.slice(-2)}`;
}
