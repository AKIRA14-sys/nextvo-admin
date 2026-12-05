/**
 * Product guides: `attributes.whats_in_the_box` and `attributes.how_to_use`.
 *
 * The product editor's save replaces `products.attributes` wholesale, so these two keys
 * have to be merged with everything else already stored — the same trap that made a
 * price-only edit delete storefront-curated keys.
 */

export const GUIDE_KEYS = ["whats_in_the_box", "how_to_use"] as const;
export type GuideKey = (typeof GUIDE_KEYS)[number];

export const GUIDE_LABELS: Record<GuideKey, string> = {
  whats_in_the_box: "What's in the box",
  how_to_use: "How to use",
};

/** Placeholders teach the expected phrasing: one item or step per line, plain English. */
export const GUIDE_PLACEHOLDERS: Record<GuideKey, string> = {
  whats_in_the_box: "1x 20,000mAh Power Bank\n1x Type-C Cable\n1x User Manual",
  how_to_use: "Charge fully to 100% before first use\nPlug your phone into the fast-charge port",
};

const MAX_ITEMS = 20;
const MAX_ITEM_LENGTH = 160;

/**
 * Parses a textarea into an array. Blank lines are dropped rather than stored, because
 * an empty bullet on a product page looks like a rendering bug.
 */
export function parseGuideList(input: string | null | undefined): string[] {
  return (input ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter(Boolean)
    .slice(0, MAX_ITEMS)
    .map((line) => line.slice(0, MAX_ITEM_LENGTH));
}

export function formatGuideList(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * Reads existing values. Older products may store a single string or a numbered string,
 * so anything non-array is still shown rather than silently discarded.
 */
export function readGuides(attributes: unknown): Record<GuideKey, string[]> {
  const record =
    attributes && typeof attributes === "object" && !Array.isArray(attributes)
      ? (attributes as Record<string, unknown>)
      : {};
  const read = (key: GuideKey): string[] => {
    const value = record[key];
    if (Array.isArray(value)) return parseGuideList(formatGuideList(value));
    if (typeof value === "string") return parseGuideList(value);
    return [];
  };
  return { whats_in_the_box: read("whats_in_the_box"), how_to_use: read("how_to_use") };
}

/**
 * Merges the guides into the full attribute object. Empty lists are removed rather than
 * stored as `[]`, so a product page can test truthiness instead of array length.
 */
export function mergeGuides(attributes: unknown, guides: Partial<Record<GuideKey, string[]>>): Record<string, unknown> {
  const base =
    attributes && typeof attributes === "object" && !Array.isArray(attributes)
      ? { ...(attributes as Record<string, unknown>) }
      : {};
  for (const key of GUIDE_KEYS) {
    const value = guides[key];
    if (value === undefined) continue;
    const cleaned = value.map((item) => item.trim()).filter(Boolean);
    if (cleaned.length) base[key] = cleaned;
    else delete base[key];
  }
  return base;
}

export function validateGuides(guides: Record<GuideKey, string[]>): string | null {
  for (const key of GUIDE_KEYS) {
    const items = guides[key];
    if (items.length > MAX_ITEMS) return `${GUIDE_LABELS[key]} allows at most ${MAX_ITEMS} lines`;
    if (items.some((item) => item.length > MAX_ITEM_LENGTH)) {
      return `${GUIDE_LABELS[key]} allows at most ${MAX_ITEM_LENGTH} characters per line`;
    }
  }
  return null;
}
