import { slugify } from "./format";

/**
 * Resolves a unique slug for a category or subcategory.
 *
 * Products already surfacing a friendly duplicate-slug error, but taxonomy
 * inserts relied on the raw Postgres constraint, so "Home & Kitchen" colliding
 * with "Home and Kitchen" produced an opaque error. This produces a stable
 * suffix instead and is pure so it can be unit tested.
 */
export function uniqueTaxonomySlug(name: string, takenSlugs: Iterable<string | null | undefined>): string {
  const base = slugify(name) || "category";
  const taken = new Set(
    [...takenSlugs]
      .filter((slug): slug is string => typeof slug === "string" && slug.length > 0)
      .map((slug) => slug.toLowerCase()),
  );
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("Could not derive a unique slug from this name; choose a different name.");
}
