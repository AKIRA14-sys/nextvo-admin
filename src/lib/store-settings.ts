/**
 * Admin-only store settings.
 *
 * The settings page has always offered a "low stock threshold", but the
 * dashboard used a hardcoded 5 and the inventory page used its own local state,
 * so changing the setting changed nothing. Both now read the same value.
 */

export const SETTINGS_KEY = "general";
export const DEFAULT_LOW_STOCK_THRESHOLD = 5;
export const MIN_LOW_STOCK_THRESHOLD = 1;
export const MAX_LOW_STOCK_THRESHOLD = 1000;

export type SettingRow = { key: string; value: unknown };

/** Normalises any stored or user-supplied threshold to a safe integer. */
export function normalizeLowStockThreshold(value: unknown): number {
  const numeric = typeof value === "string" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric)) return DEFAULT_LOW_STOCK_THRESHOLD;
  const rounded = Math.round(numeric);
  if (rounded < MIN_LOW_STOCK_THRESHOLD) return MIN_LOW_STOCK_THRESHOLD;
  if (rounded > MAX_LOW_STOCK_THRESHOLD) return MAX_LOW_STOCK_THRESHOLD;
  return rounded;
}

/** Reads the threshold from the settings rows returned by Supabase. */
export function lowStockThresholdFromRows(rows: readonly SettingRow[] | null | undefined): number {
  for (const row of rows || []) {
    if (row?.key !== SETTINGS_KEY) continue;
    const value = row.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    return normalizeLowStockThreshold((value as Record<string, unknown>).low_stock_threshold);
  }
  return DEFAULT_LOW_STOCK_THRESHOLD;
}

/**
 * Reads the threshold without ever blocking the caller: an unavailable settings
 * table (for example before the Admin SQL is applied) falls back to the default.
 */
export async function readLowStockThreshold(client: { from: (table: string) => unknown }): Promise<number> {
  try {
    const query = client.from("nextvo_store_settings") as {
      select: (columns: string) => Promise<{ data: SettingRow[] | null; error: unknown }>;
    };
    const { data, error } = await query.select("key,value");
    if (error) return DEFAULT_LOW_STOCK_THRESHOLD;
    return lowStockThresholdFromRows(data);
  } catch {
    return DEFAULT_LOW_STOCK_THRESHOLD;
  }
}
