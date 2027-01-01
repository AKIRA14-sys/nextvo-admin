import type { ProductVideoMimeType } from "./product-video";

export type UploadedProductVideo = {
  storage_path: string;
  preview_url: string;
  mime_type: ProductVideoMimeType;
  size_bytes: number;
};

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function uploadProductVideo(file: File, uploadId: string): Promise<UploadedProductVideo> {
  const body = new FormData();
  body.append("file", file);
  body.append("upload_id", uploadId);
  const response = await fetch("/api/admin/product-videos/upload", { method: "POST", body });
  const data = await responseJson(response);
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Video upload failed.");
  if (
    typeof data.storage_path !== "string" ||
    typeof data.preview_url !== "string" ||
    typeof data.mime_type !== "string" ||
    typeof data.size_bytes !== "number"
  ) {
    throw new Error("The video upload returned incomplete metadata; retry before saving.");
  }
  return {
    storage_path: data.storage_path,
    preview_url: data.preview_url,
    mime_type: data.mime_type as ProductVideoMimeType,
    size_bytes: data.size_bytes,
  };
}

export async function getAdminProductVideoPreview(path: string): Promise<string> {
  const response = await fetch(`/api/admin/product-videos/preview?path=${encodeURIComponent(path)}`);
  const data = await responseJson(response);
  if (!response.ok || typeof data.url !== "string") {
    throw new Error(typeof data.error === "string" ? data.error : "Could not load the private video preview.");
  }
  return data.url;
}

export async function removeAdminProductVideo(path: string): Promise<void> {
  const response = await fetch("/api/admin/product-videos/storage", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  const data = await responseJson(response);
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Could not remove the video file.");
}
