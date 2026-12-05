/**
 * Daily low-stock digest message.
 *
 * Lives outside the route because a Next.js route module may only export route handlers
 * and route config; a helper exported from it fails the production build.
 */

export type StockRow = { id: string; name: string; stock_quantity: number };

/** Keeps the digest readable on a phone screen and inside one WhatsApp message. */
export function buildDigestMessage(rows: readonly StockRow[], threshold: number, storeName: string): string {
  if (rows.length === 0) return `${storeName}: no products are at or below ${threshold} in stock.`;
  const shown = rows.slice(0, 15);
  const lines = shown.map((row) => `• ${row.name}: ${row.stock_quantity}`);
  const more = rows.length - shown.length;
  return [
    `${storeName}: ${rows.length} product${rows.length === 1 ? "" : "s"} at or below ${threshold} in stock.`,
    ...lines,
    ...(more > 0 ? [`…and ${more} more in Inventory.`] : []),
  ].join("\n");
}
