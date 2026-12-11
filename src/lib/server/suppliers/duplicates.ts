/**
 * Finding near-duplicate listings.
 *
 * The same physical product appears many times: re-listed by the same supplier, listed by
 * a supplier's resellers, or listed on both Ebizan and the international source. The
 * database's unique key is `(source, source_product_id)`, which correctly stops the
 * *same listing* being stored twice — but it cannot see that listing A and listing B are
 * the same *product*.
 *
 * This module groups listings that are almost certainly the same item, so the owner (and
 * the price comparison) can treat them together. It is conservative on purpose: it groups
 * only on a high token overlap within the same source category, because a false merge hides
 * a real alternative, which is worse than showing two similar rows.
 */

import { tokenise } from "./match";

export type DuplicateInput = {
  id: string;
  name: string;
  category?: string | null;
  source?: string | null;
  price?: number | null;
  currency?: string | null;
};

export type DuplicateGroup<T extends DuplicateInput = DuplicateInput> = {
  /** A stable key for the group: the id of its lowest-scoring member. */
  key: string;
  items: T[];
  /** Why these were grouped, for display. */
  reason: string;
};

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) if (b.has(t)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

/**
 * Groups near-duplicates.
 *
 * `threshold` is the token-overlap ratio at which two listings are considered the same
 * product. 0.8 is deliberately high: "iPhone 13 128GB" and "iPhone 13 256GB" overlap
 * heavily and are *different products*, so the default keeps them apart, and only "PP PE
 * Pelletizing Line Single Screw" vs "PP/PE Pelletizing Line (Single Screw)" collapses.
 */
export function groupDuplicates<T extends DuplicateInput>(items: T[], threshold = 0.8): DuplicateGroup<T>[] {
  const tokens = items.map((item) => new Set(tokenise(item.name)));
  const parent = items.map((_, index) => index);

  function find(index: number): number {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  }
  function union(a: number, b: number): void {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }

  const categoryOf = (item: T) => item.category?.trim().toLowerCase() ?? "";

  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      // Different categories are never merged, even if the names overlap.
      if (categoryOf(items[i]!) !== categoryOf(items[j]!)) continue;
      if (jaccard(tokens[i]!, tokens[j]!) >= threshold) union(i, j);
    }
  }

  const groups = new Map<number, T[]>();
  for (let i = 0; i < items.length; i += 1) {
    const root = find(i);
    const bucket = groups.get(root) ?? [];
    bucket.push(items[i]!);
    groups.set(root, bucket);
  }

  return [...groups.values()]
    .filter((group) => group.length > 1)
    .map((group) => {
      const sorted = [...group].sort((a, b) => a.id.localeCompare(b.id));
      return {
        key: sorted[0]!.id,
        items: sorted,
        reason: `${sorted.length} listings share the same product name and category.`,
      };
    });
}
