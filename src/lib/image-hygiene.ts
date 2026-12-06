/**
 * Image hygiene for supplier galleries.
 *
 * Marketplaces serve the same photo at several sizes. Jumia, for example, returns
 * `.../fit-in/680x680/filters:fill(white)/product/34/7833024/1.jpg?9242` and
 * `.../fit-in/500x500/filters:fill(white)/product/34/7833024/1.jpg?9242` for one
 * product — two identical pictures at different resolutions. Deduplicating on the
 * full URL string keeps both, so the admin ends up publishing the same photo twice.
 *
 * The fix is to deduplicate on image *identity* (host + path, with size and filter
 * instructions removed) and keep the largest rendition of each. Pure functions with
 * no network access, so the rules are easy to test.
 */

/** A resize segment such as `680x680`, `fit-in/300x300` or `w_500,h_400`. */
const RESIZE_SEGMENT = /^\d{1,5}x\d{1,5}$/;
/**
 * Image-transformation directives and imgproxy verbs. They change how a photo is
 * framed or served, not which photo it is. `fit-in` and `unsafe` are literal tokens
 * from the imgproxy URL grammar, so dropping them cannot merge two different photos.
 */
const TRANSFORM_SEGMENT = /^(?:filters:|w_\d|h_\d|q_\d|c_fill|dpr_|fit-in$|unsafe$)/i;

/**
 * Below this on the longest edge, a photo is a thumbnail. Set to 300 rather than
 * "any small value" because Jumia, the largest source, serves most of its gallery at
 * exactly 300x300 — treating 300 as a thumbnail would leave the owner nothing ticked.
 */
export const MIN_USABLE_EDGE = 300;

function segments(url: URL): string[] {
  return url.pathname.split("/").filter(Boolean);
}

/**
 * Identity of the underlying photo, ignoring the size it was requested at.
 *
 * Returns `null` for values that are not usable HTTPS URLs, matching the handoff
 * validation rules that reject credentials and non-HTTPS sources.
 */
export function imageIdentity(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const kept = segments(url)
    .filter((segment) => !RESIZE_SEGMENT.test(segment) && !TRANSFORM_SEGMENT.test(segment))
    .join("/");
  return `${url.hostname.toLowerCase()}/${kept}`.toLowerCase();
}

/**
 * Largest edge the URL advertises, in pixels.
 *
 * Several segments can carry a size (`fit-in/680x680`). The widest one wins because
 * a pipeline that scales to 680 is serving better source data than one scaling to 150.
 * Returns `null` when the URL says nothing about size — common for direct CDN links,
 * and a missing size must never be read as "small".
 */
export function imageLongEdge(value: string): number | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  let largest: number | null = null;
  for (const segment of segments(url)) {
    const box = /^(\d{1,5})x(\d{1,5})$/.exec(segment);
    if (box) {
      const edge = Math.max(Number(box[1]), Number(box[2]));
      if (edge > 0 && (largest === null || edge > largest)) largest = edge;
      continue;
    }
    // Named width/height pairs, e.g. `w_900,h_600`, appear on some CDNs.
    for (const hint of Array.from(segment.matchAll(/[wh]_(\d{1,5})/gi))) {
      const edge = Number(hint[1]);
      if (edge > 0 && (largest === null || edge > largest)) largest = edge;
    }
  }
  return largest;
}

/** True only when the URL proves the image is small. Unknown sizes are not thumbnails. */
export function isThumbnail(value: string, minEdge = MIN_USABLE_EDGE): boolean {
  const edge = imageLongEdge(value);
  return edge !== null && edge < minEdge;
}

/**
 * Collapses size/format duplicates, keeping the highest-resolution rendition of each
 * photo in the position where that photo first appeared.
 *
 * Order is preserved so the first supplier image stays the primary photo. URLs that
 * cannot be parsed are dropped rather than passed through, because the caller is
 * about to store them.
 */
export function dedupeImages(values: readonly string[], maxCount: number): string[] {
  const best = new Map<string, { url: string; edge: number | null; order: number }>();
  values.forEach((value, order) => {
    const identity = imageIdentity(value);
    if (!identity) {
      // Identity needs HTTPS; keep anything already accepted that simply will not parse.
      if (!/^https:\/\//i.test(value)) return;
    }
    const key = identity ?? `raw:${value}`;
    const edge = imageLongEdge(value);
    const current = best.get(key);
    if (!current) {
      best.set(key, { url: value, edge, order });
      return;
    }
    // Prefer the larger rendition; an unknown size never beats a known one.
    const better = edge !== null && (current.edge === null || edge > current.edge);
    if (better) best.set(key, { ...current, url: value, edge });
  });
  return Array.from(best.values())
    .sort((left, right) => left.order - right.order)
    .map((entry) => entry.url)
    .slice(0, maxCount);
}

/**
 * Photos worth pre-selecting on the import screen: real product shots, largest
 * rendition first. Thumbnails are still offered to the owner, just not ticked by
 * default — a 150px image blown up on a product page looks like a broken listing.
 */
export function preferProductShots(values: readonly string[], limit: number): string[] {
  const unique = dedupeImages(values, Number.MAX_SAFE_INTEGER);
  const fullSize = unique.filter((value) => !isThumbnail(value));
  return (fullSize.length ? fullSize : unique).slice(0, limit);
}

/**
 * Human-readable reason a gallery was cleaned up, for the import notice. Returns
 * `null` when nothing changed so the UI stays quiet on clean imports.
 */
export function describeImageCleanup(before: readonly string[], after: readonly string[]): string | null {
  const removed = before.length - after.length;
  // An empty result is reported by the import screen's own "no images" message.
  if (removed <= 0 || after.length === 0) return null;
  const thumbnails = after.filter((value) => isThumbnail(value)).length;
  const parts = [`${removed} duplicate or low-resolution image${removed === 1 ? "" : "s"} removed`];
  if (thumbnails) parts.push(`${thumbnails} thumbnail${thumbnails === 1 ? "" : "s"} left unticked`);
  return `${parts.join("; ")}. Check the selection before copying into Storage.`;
}
