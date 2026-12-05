/**
 * Storefront settings shared by the Control Center.
 *
 * Types mirror `public.store_settings` from the storefront's migration 010, and the
 * defaults mirror its seed values, so an Admin screen rendered before the shared row
 * loads still shows the same numbers checkout will use.
 */

export type PodCoverage = "ibadan_only" | "nationwide";

export type StorefrontSettings = {
  owner_name: string;
  store_location: string;
  whatsapp_number: string;
  working_hours: string;

  pod_enabled: boolean;
  pod_coverage: PodCoverage;
  commitment_fee_ibadan_ngn: string;
  commitment_fee_outside_ngn: string;

  first_orders_promo_enabled: boolean;
  first_orders_promo_limit: string;
  first_orders_free_ibadan_delivery: boolean;
  first_orders_gift_label: string;

  ibadan_delivery_fee_ngn: string;
  ibadan_cutoff_hour: string;
  ibadan_same_day_note: string;
  outside_ibadan_delivery_note: string;

  pre_dispatch_video_enabled: boolean;
  inspect_before_balance_enabled: boolean;
  return_window_days_min: string;
  return_window_days_max: string;
  return_policy_summary: string;
};

/**
 * Money and counts are held as strings in the form so a field can be empty mid-edit
 * without silently becoming 0. The RPC receives exactly what is displayed.
 */
export const DEFAULT_STOREFRONT_SETTINGS: StorefrontSettings = {
  owner_name: "Akira",
  store_location: "Ring Road / Challenge, Ibadan, Oyo State",
  whatsapp_number: "08079239097",
  working_hours: "Mon–Sat, 8:00 AM – 7:00 PM (Fast human reply on WhatsApp)",

  pod_enabled: true,
  pod_coverage: "ibadan_only",
  commitment_fee_ibadan_ngn: "1500",
  commitment_fee_outside_ngn: "2000",

  first_orders_promo_enabled: true,
  first_orders_promo_limit: "20",
  first_orders_free_ibadan_delivery: true,
  first_orders_gift_label: "Free Type-C Cable Gift",

  ibadan_delivery_fee_ngn: "1500",
  ibadan_cutoff_hour: "12",
  ibadan_same_day_note: "Order before 12:00 PM for same-day Ibadan delivery; after 12:00 PM arrives next day.",
  outside_ibadan_delivery_note: "2–3 business days delivery outside Ibadan.",

  pre_dispatch_video_enabled: true,
  inspect_before_balance_enabled: true,
  return_window_days_min: "3",
  return_window_days_max: "5",
  return_policy_summary:
    "If an item does not work or arrives faulty, message NEXTVO on WhatsApp within 3–5 days with a short video of the fault for fast return or replacement.",
};

/** The row shape PostgREST returns; every column is non-null in the table definition. */
export type SettingsRow = Record<string, unknown>;

function str(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Converts a database row into form values. Numeric columns arrive as numbers (or as
 * strings through PostgREST's JSON encoding), so both are accepted.
 */
export function settingsFromRow(row: SettingsRow | null | undefined): StorefrontSettings {
  if (!row) return { ...DEFAULT_STOREFRONT_SETTINGS };
  const d = DEFAULT_STOREFRONT_SETTINGS;
  const coverage = row.pod_coverage === "nationwide" ? "nationwide" : "ibadan_only";
  return {
    owner_name: str(row.owner_name, d.owner_name),
    store_location: str(row.store_location, d.store_location),
    whatsapp_number: str(row.whatsapp_number, d.whatsapp_number),
    working_hours: str(row.working_hours, d.working_hours),

    pod_enabled: bool(row.pod_enabled, d.pod_enabled),
    pod_coverage: coverage,
    commitment_fee_ibadan_ngn: str(row.commitment_fee_ibadan_ngn, d.commitment_fee_ibadan_ngn),
    commitment_fee_outside_ngn: str(row.commitment_fee_outside_ngn, d.commitment_fee_outside_ngn),

    first_orders_promo_enabled: bool(row.first_orders_promo_enabled, d.first_orders_promo_enabled),
    first_orders_promo_limit: str(row.first_orders_promo_limit, d.first_orders_promo_limit),
    first_orders_free_ibadan_delivery: bool(row.first_orders_free_ibadan_delivery, d.first_orders_free_ibadan_delivery),
    first_orders_gift_label: str(row.first_orders_gift_label, d.first_orders_gift_label),

    ibadan_delivery_fee_ngn: str(row.ibadan_delivery_fee_ngn, d.ibadan_delivery_fee_ngn),
    ibadan_cutoff_hour: str(row.ibadan_cutoff_hour, d.ibadan_cutoff_hour),
    ibadan_same_day_note: str(row.ibadan_same_day_note, d.ibadan_same_day_note),
    outside_ibadan_delivery_note: str(row.outside_ibadan_delivery_note, d.outside_ibadan_delivery_note),

    pre_dispatch_video_enabled: bool(row.pre_dispatch_video_enabled, d.pre_dispatch_video_enabled),
    inspect_before_balance_enabled: bool(row.inspect_before_balance_enabled, d.inspect_before_balance_enabled),
    return_window_days_min: str(row.return_window_days_min, d.return_window_days_min),
    return_window_days_max: str(row.return_window_days_max, d.return_window_days_max),
    return_policy_summary: str(row.return_policy_summary, d.return_policy_summary),
  };
}

/** Only the changed keys are sent, so two operators editing different cards do not clobber each other. */
export function changedSettings(next: StorefrontSettings, previous: StorefrontSettings): Partial<StorefrontSettings> {
  const patch: Partial<StorefrontSettings> = {};
  for (const key of Object.keys(next) as (keyof StorefrontSettings)[]) {
    if (next[key] !== previous[key]) {
      // Assigned per key; the union of value types makes a direct spread unprovable to TS.
      (patch as Record<string, unknown>)[key] = next[key];
    }
  }
  return patch;
}

export type SettingsIssue = { field: keyof StorefrontSettings | "form"; message: string };

const money = /^\d+(\.\d{1,2})?$/;

/**
 * Client-side mirror of the SQL validation. Doing this first means a bad value highlights
 * the field that caused it instead of surfacing a plpgsql exception as a red toast.
 */
export function validateSettings(form: StorefrontSettings): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  const moneyFields: (keyof StorefrontSettings)[] = [
    "commitment_fee_ibadan_ngn",
    "commitment_fee_outside_ngn",
    "ibadan_delivery_fee_ngn",
  ];
  for (const field of moneyFields) {
    const value = String(form[field]).trim();
    if (!money.test(value)) issues.push({ field, message: "Enter a Naira amount, for example 1500" });
  }

  const cutoff = Number(form.ibadan_cutoff_hour);
  if (!Number.isInteger(cutoff) || cutoff < 0 || cutoff > 23) {
    issues.push({ field: "ibadan_cutoff_hour", message: "Cutoff hour must be a whole number from 0 to 23" });
  }

  const limit = Number(form.first_orders_promo_limit);
  if (!Number.isInteger(limit) || limit < 0) {
    issues.push({ field: "first_orders_promo_limit", message: "Promo limit must be zero or more" });
  }

  const min = Number(form.return_window_days_min);
  const max = Number(form.return_window_days_max);
  if (!Number.isInteger(min) || min < 1) {
    issues.push({ field: "return_window_days_min", message: "Return window must be at least 1 day" });
  }
  if (!Number.isInteger(max) || (Number.isInteger(min) && max < min)) {
    issues.push({ field: "return_window_days_max", message: "Maximum cannot be shorter than the minimum" });
  }

  if (!/^\+?[0-9]{7,20}$/.test(form.whatsapp_number.replace(/[\s-]/g, ""))) {
    issues.push({ field: "whatsapp_number", message: "Enter a WhatsApp number with 7–20 digits" });
  }
  if (!form.owner_name.trim()) issues.push({ field: "owner_name", message: "Owner name is required" });
  if (!form.store_location.trim()) issues.push({ field: "store_location", message: "Store location is required" });
  return issues;
}

/** Turns a stored number like `08079239097` into a wa.me link in E.164 form. */
export function whatsappLink(rawNumber: string, text?: string): string {
  const digits = rawNumber.replace(/[^\d]/g, "");
  const international = digits.startsWith("0") ? `234${digits.slice(1)}` : digits;
  const query = text ? `?text=${encodeURIComponent(text)}` : "";
  return `https://wa.me/${international}${query}`;
}

export type PromoState = {
  enabled: boolean;
  used: number;
  limit: number;
  remaining: number;
  /** The promo has run its course; checkout stops applying perks at this point. */
  exhausted: boolean;
  label: string;
};

/**
 * The badge the operator sees above the promo card, matching what checkout will do:
 * the storefront counts `payment_status in ('commitment_paid','paid')` against the limit.
 */
export function promoState(enabled: boolean, used: number, limit: number): PromoState {
  const safeUsed = Number.isFinite(used) ? Math.max(0, used) : 0;
  const safeLimit = Number.isFinite(limit) ? Math.max(0, limit) : 0;
  const remaining = Math.max(0, safeLimit - safeUsed);
  const exhausted = safeLimit > 0 ? safeUsed >= safeLimit : true;
  const label = !enabled
    ? `Promo is OFF (${safeUsed} orders recorded)`
    : exhausted
      ? `Promo Auto-Completed (${safeUsed}/${safeLimit})`
      : `${safeUsed} / ${safeLimit} Promo Orders Used — ${remaining} Spot${remaining === 1 ? "" : "s"} Remaining`;
  return { enabled, used: safeUsed, limit: safeLimit, remaining, exhausted, label };
}

/** Percentage of the promo consumed, clamped for the progress bar. */
export function promoPercent(state: PromoState): number {
  if (state.limit <= 0) return 100;
  return Math.min(100, Math.max(0, (state.used / state.limit) * 100));
}
