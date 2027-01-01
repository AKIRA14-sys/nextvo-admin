/**
 * Product demonstration-video contracts shared by the Admin UI, upload route and tests.
 * Binary content is never a database value: uploads contain only a private Storage path.
 */

import ipaddr from "ipaddr.js";

export const PRODUCT_VIDEO_BUCKET = "product-videos";
export const PRODUCT_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
export const PRODUCT_VIDEO_MIME_TYPES = ["video/mp4", "video/webm"] as const;
export type ProductVideoMimeType = (typeof PRODUCT_VIDEO_MIME_TYPES)[number];
export type ProductVideoSourceType = "url" | "upload";
export type ProductVideoStatus = "draft" | "pending" | "approved" | "rejected";

export type ProductVideoDraft = {
  id?: string;
  sourceType: ProductVideoSourceType;
  /** External URL, a local blob preview, or an Admin signed preview URL. */
  url: string;
  storagePath?: string;
  file?: File;
  mimeType: string;
  sizeBytes: number;
  posterUrl: string;
  thumbnailUrl: string;
  rightsConfirmed: boolean;
  status: ProductVideoStatus;
  active: boolean;
  uploadId: string;
  uploadStatus?: "uploading" | "uploaded" | "failed";
  uploadError?: string;
};

export type ProductVideoRpcConfig =
  | { action: "remove"; id: string }
  | {
      action: "upsert";
      id?: string;
      video: {
        source_type: ProductVideoSourceType;
        video_url: string | null;
        storage_path: string | null;
        poster_url: string | null;
        thumbnail_url: string | null;
        mime_type: string | null;
        size_bytes: number | null;
        rights_confirmed: boolean;
      };
    };

export function productVideoExtension(mime: string): "mp4" | "webm" {
  if (mime === "video/mp4") return "mp4";
  if (mime === "video/webm") return "webm";
  throw new Error("Choose an MP4 or WebM video.");
}

export function validateProductVideoFile(file: { name: string; type: string; size: number }): string | null {
  if (!file.size) return `${file.name || "Video"}: choose a non-empty video file.`;
  if (file.size > PRODUCT_VIDEO_MAX_BYTES) {
    return `${file.name || "Video"}: video files must be 100 MB or smaller.`;
  }
  if (!PRODUCT_VIDEO_MIME_TYPES.includes(file.type as ProductVideoMimeType)) {
    return `${file.name || "Video"}: choose an MP4 (video/mp4) or WebM (video/webm) file.`;
  }
  return null;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return new TextDecoder("ascii").decode(bytes.subarray(start, end));
}

const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "iso7",
  "iso8",
  "iso9",
  "avc1",
  "mp41",
  "mp42",
  "dash",
  "msdh",
  "msdv",
  "M4V ",
  "M4A ",
  "MSNV",
  "ndash",
]);

/** Sniff the container signature, rather than trusting a browser-supplied MIME type. */
export function sniffProductVideoMime(bytes: Uint8Array): ProductVideoMimeType | null {
  // ISO-BMFF permits leading free/wide boxes before ftyp. Walk those boxes rather
  // than requiring ftyp at byte four, while keeping the scan bounded. Check the
  // major/compatible brands too: an ftyp box alone also occurs in QuickTime/3GP.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const limit = Math.min(bytes.length, 65_536);
  let offset = 0;
  while (offset + 8 <= limit) {
    const size = view.getUint32(offset);
    const kind = ascii(bytes, offset + 4, offset + 8);
    let boxSize = size;
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > limit) break;
      const large = view.getBigUint64(offset + 8);
      if (large < BigInt(16) || large > BigInt(Number.MAX_SAFE_INTEGER)) break;
      boxSize = Number(large);
      headerSize = 16;
    } else if (size === 0) {
      boxSize = limit - offset;
    } else if (size < 8) {
      break;
    }
    if (kind === "ftyp") {
      if (boxSize < headerSize + 8) return null;
      const brandStart = offset + headerSize;
      const brandEnd = Math.min(offset + boxSize, limit);
      for (let cursor = brandStart; cursor + 4 <= brandEnd; cursor += 4) {
        if (MP4_BRANDS.has(ascii(bytes, cursor, cursor + 4))) return "video/mp4";
      }
      return null;
    }
    if (boxSize < headerSize || boxSize > Number.MAX_SAFE_INTEGER) break;
    offset += boxSize;
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    // WebM is an EBML container with a webm DocType. Looking in the header avoids
    // accepting an arbitrary MKV/AVI file merely because it has a video MIME label.
    const header = ascii(bytes, 0, Math.min(bytes.length, 65_536)).toLowerCase();
    if (header.includes("webm")) return "video/webm";
  }
  return null;
}

export function validateProductVideoHeader(bytes: Uint8Array, declaredMime: string): string | null {
  const actual = sniffProductVideoMime(bytes);
  if (!actual) return "The file does not have a valid MP4 or WebM container signature.";
  if (actual !== declaredMime) return `The file signature is ${actual}, but its declared type is ${declaredMime}.`;
  return null;
}

function publicVideoHostname(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".test", ".invalid", ".example"].some((suffix) =>
      host.endsWith(suffix),
    )
  )
    return false;
  if (host.includes(":")) {
    try {
      return ipaddr.isValid(host) && ipaddr.parse(host).range() === "unicast";
    } catch {
      return false;
    }
  }
  if (ipaddr.isValid(host)) return ipaddr.parse(host).range() === "unicast";
  return true;
}

/** Trusted links are public HTTPS URLs, never credential-bearing or private-network links. */
export function getProductVideoUrlError(value: string, label = "Video URL"): string | null {
  const raw = value.trim();
  if (!raw) return `${label} is required.`;
  if (raw.length > 2048) return `${label} must be 2048 characters or fewer.`;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hostname.length > 253 ||
      !publicVideoHostname(url.hostname)
    ) {
      return `${label} must be a public HTTPS URL without embedded credentials.`;
    }
    return null;
  } catch {
    return `${label} must be a valid public HTTPS URL.`;
  }
}

export function normalizeProductVideoUrl(value: string): string {
  const error = getProductVideoUrlError(value);
  if (error) throw new Error(error);
  return new URL(value.trim()).toString();
}

export function getOptionalProductVideoUrlError(value: string, label: string): string | null {
  return value.trim() ? getProductVideoUrlError(value, label) : null;
}

export function validProductVideoStoragePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1000 &&
    !value.startsWith("/") &&
    !value.includes("..") &&
    !value.includes("\\") &&
    !/[^A-Za-z0-9._/-]/.test(value) &&
    !/^https?:\/\//i.test(value)
  );
}

/** Validate the exact metadata sent to the transactional product writer. */
export function getProductVideoDraftError(video: ProductVideoDraft): string | null {
  if (video.uploadStatus === "uploading") return "Wait for the video upload to finish before saving.";
  if (video.sourceType === "upload") {
    const fileError = video.file ? validateProductVideoFile(video.file) : null;
    if (fileError) return fileError;
    if (!video.storagePath) {
      return video.file
        ? "The video has not been uploaded to private Storage. Retry the upload before saving."
        : "Choose a video file or retry its upload before saving.";
    }
    if (!validProductVideoStoragePath(video.storagePath)) {
      return "The video Storage path is invalid; retry the upload.";
    }
    if (!PRODUCT_VIDEO_MIME_TYPES.includes(video.mimeType as ProductVideoMimeType)) {
      return "Choose an MP4 or WebM video.";
    }
    if (!Number.isSafeInteger(video.sizeBytes) || video.sizeBytes <= 0 || video.sizeBytes > PRODUCT_VIDEO_MAX_BYTES) {
      return "The video size is invalid; choose the file again.";
    }
  } else {
    const urlError = getProductVideoUrlError(video.url, "Trusted video URL");
    if (urlError) return urlError;
    if (!video.rightsConfirmed) return "Confirm that you have permission to use the external video URL.";
  }
  const posterError = getOptionalProductVideoUrlError(video.posterUrl, "Poster URL");
  if (posterError) return posterError;
  const thumbnailError = getOptionalProductVideoUrlError(video.thumbnailUrl, "Thumbnail URL");
  if (thumbnailError) return thumbnailError;
  return null;
}

/**
 * Build the optional admin-only video member of p_private. Omitting it preserves the
 * saved row; replacement/removal always requires an explicit editor action.
 */
export function buildProductVideoRpcConfig(
  video: ProductVideoDraft | null,
  savedVideo: ProductVideoDraft | null,
  dirty: boolean,
): ProductVideoRpcConfig | null {
  if (!dirty) return null;
  if (!video) {
    // Removing a not-yet-saved selection is a no-op at the database boundary.
    if (!savedVideo) return null;
    if (!savedVideo.id) throw new Error("The saved video has no ID; reload the product before removing it.");
    return { action: "remove", id: savedVideo.id };
  }
  const draftError = getProductVideoDraftError(video);
  if (draftError) throw new Error(draftError);
  const id = video.id || savedVideo?.id || undefined;
  if (video.sourceType === "upload") {
    if (!video.storagePath) throw new Error("The video has not been uploaded to private Storage.");
    return {
      action: "upsert",
      ...(id ? { id } : {}),
      video: {
        source_type: "upload",
        video_url: null,
        storage_path: video.storagePath,
        poster_url: video.posterUrl.trim() ? normalizeProductVideoUrl(video.posterUrl) : null,
        thumbnail_url: video.thumbnailUrl.trim() ? normalizeProductVideoUrl(video.thumbnailUrl) : null,
        mime_type: video.mimeType,
        size_bytes: video.sizeBytes,
        rights_confirmed: true,
      },
    };
  }
  return {
    action: "upsert",
    ...(id ? { id } : {}),
    video: {
      source_type: "url",
      video_url: normalizeProductVideoUrl(video.url),
      storage_path: null,
      poster_url: video.posterUrl.trim() ? normalizeProductVideoUrl(video.posterUrl) : null,
      thumbnail_url: video.thumbnailUrl.trim() ? normalizeProductVideoUrl(video.thumbnailUrl) : null,
      mime_type: null,
      size_bytes: null,
      rights_confirmed: video.rightsConfirmed,
    },
  };
}

/** The public visibility predicate is mirrored by the SQL public view and playback route. */
export function isPublicProductVideo(
  video: Pick<ProductVideoDraft, "status" | "active">,
  productActive: boolean,
  publicationStatus: string,
): boolean {
  return video.status === "approved" && video.active && productActive && publicationStatus === "published";
}
