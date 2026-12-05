/**
 * Storage paths owned by a product.
 *
 * The product editor uploads every rendition under `${userId}/` and stores the
 * canonical list only in the private details table, so a delete needs the DB
 * rows read first. Without this the bucket accumulated permanently public
 * orphans whose content hashes could also be re-linked by a later import.
 */

export const PRODUCT_IMAGE_BUCKET = "product-images";

export type StoredImageSource = {
  image_url?: unknown;
  card_image_url?: unknown;
  background_options?: unknown;
  selected_background_url?: unknown;
};

const STORAGE_OBJECT_PATH = "/storage/v1/object/public/";

/**
 * Extracts the object path from a public Storage URL.
 *
 * Returns null for anything that is not a public object in this project's
 * bucket, because deleting an arbitrary URL would be meaningless at best and a
 * privilege error at worst. Already-urlencoded paths are returned unchanged.
 */
export function storageObjectPath(url: unknown, storageOrigin: string, bucket = PRODUCT_IMAGE_BUCKET): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const image = new URL(url);
    const origin = new URL(storageOrigin);
    if (image.origin !== origin.origin) return null;
    const prefix = `${origin.pathname.replace(/\/$/, "")}${STORAGE_OBJECT_PATH}${bucket}/`;
    if (!image.pathname.startsWith(prefix)) return null;
    const path = image.pathname.slice(prefix.length);
    return path ? decodeURIComponent(path) : null;
  } catch {
    return null;
  }
}

/**
 * Collects every Storage object path referenced by a product's image rows and
 * private source metadata.
 */
export function collectProductStoragePaths(
  imageUrls: Iterable<unknown>,
  imageSources: unknown,
  storageOrigin: string,
  bucket = PRODUCT_IMAGE_BUCKET,
): string[] {
  const paths = new Set<string>();
  const add = (value: unknown) => {
    const path = storageObjectPath(value, storageOrigin, bucket);
    if (path) paths.add(path);
  };

  for (const url of imageUrls) add(url);

  if (Array.isArray(imageSources)) {
    for (const item of imageSources) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const source = item as StoredImageSource;
      add(source.image_url);
      add(source.card_image_url);
      add(source.selected_background_url);
      if (Array.isArray(source.background_options)) {
        for (const background of source.background_options) {
          if (!background || typeof background !== "object" || Array.isArray(background)) continue;
          add((background as StoredImageSource).image_url);
          add((background as StoredImageSource).card_image_url);
        }
      }
    }
  }

  return [...paths];
}
