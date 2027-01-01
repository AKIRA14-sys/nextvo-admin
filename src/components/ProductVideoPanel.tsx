"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Check, Link2, LoaderCircle, ShieldCheck, Trash2, Upload, Video } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { getAdminProductVideoPreview, removeAdminProductVideo, uploadProductVideo } from "@/lib/product-video-client";
import {
  getProductVideoUrlError,
  normalizeProductVideoUrl,
  validateProductVideoFile,
  type ProductVideoDraft,
  type ProductVideoStatus,
} from "@/lib/product-video";
import { safeError } from "@/lib/format";

type BusyState = "upload" | "review" | "preview" | null;

type Props = {
  productId: string | null;
  video: ProductVideoDraft | null;
  savedVideo: ProductVideoDraft | null;
  dirty: boolean;
  disabled: boolean;
  uncertain: boolean;
  onChange: (next: ProductVideoDraft | null) => void;
  onPreviewChange: (next: ProductVideoDraft) => void;
  onApprovalChange: (next: ProductVideoDraft) => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
};

function blankDraft(saved: ProductVideoDraft | null, sourceType: "url" | "upload"): ProductVideoDraft {
  return {
    id: saved?.id,
    sourceType,
    url: "",
    storagePath: undefined,
    file: undefined,
    mimeType: "",
    sizeBytes: 0,
    posterUrl: saved?.posterUrl || "",
    thumbnailUrl: saved?.thumbnailUrl || "",
    rightsConfirmed: sourceType === "upload",
    status: "draft",
    active: false,
    uploadId: crypto.randomUUID(),
  };
}

export function ProductVideoPanel({
  productId,
  video,
  savedVideo,
  dirty,
  disabled,
  uncertain,
  onChange,
  onPreviewChange,
  onApprovalChange,
  onError,
  onNotice,
}: Props) {
  const [busy, setBusyState] = useState<BusyState>(null);
  const [urlInput, setUrlInput] = useState("");
  const fileInput = useRef<HTMLInputElement | null>(null);
  const selectionRef = useRef(0);
  const operationRef = useRef(0);
  const busyRef = useRef<BusyState>(null);
  const videoRef = useRef(video);
  const mounted = useRef(true);

  function beginBusy(kind: Exclude<BusyState, null>): number {
    const operation = ++operationRef.current;
    busyRef.current = kind;
    setBusyState(kind);
    return operation;
  }

  function endBusy(operation: number) {
    if (mounted.current && operationRef.current === operation) {
      busyRef.current = null;
      setBusyState(null);
    }
  }
  useEffect(() => {
    videoRef.current = video;
  }, [video]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (videoRef.current?.url.startsWith("blob:")) URL.revokeObjectURL(videoRef.current.url);
    };
  }, []);
  useEffect(() => {
    // A route can reuse this component for another product. Invalidate any response
    // belonging to the previous product instead of letting it overwrite the new form.
    selectionRef.current += 1;
    operationRef.current += 1;
    busyRef.current = null;
    setBusyState(null);
  }, [productId]);

  function update(patch: Partial<ProductVideoDraft>) {
    const current = videoRef.current;
    if (!current) return;
    const next = { ...current, ...patch };
    videoRef.current = next;
    onChange(next);
  }

  function releaseSelection(previous: ProductVideoDraft | null) {
    if (!previous) return;
    if (previous.url.startsWith("blob:")) URL.revokeObjectURL(previous.url);
    const temporaryPath = previous.storagePath;
    if (temporaryPath && temporaryPath !== savedVideo?.storagePath) {
      void removeAdminProductVideo(temporaryPath).catch((caught) =>
        onNotice(`An unused private video upload could not be removed: ${safeError(caught)}`),
      );
    }
  }

  async function uploadDraft(draft: ProductVideoDraft, selection = selectionRef.current) {
    if (!draft.file || busyRef.current) return;
    const operation = beginBusy("upload");
    const base = videoRef.current?.uploadId === draft.uploadId ? videoRef.current : draft;
    const uploading: ProductVideoDraft = {
      ...base,
      file: draft.file,
      uploadId: draft.uploadId,
      uploadStatus: "uploading",
      uploadError: undefined,
    };
    videoRef.current = uploading;
    onChange(uploading);
    try {
      const uploaded = await uploadProductVideo(draft.file, draft.uploadId);
      if (!mounted.current || selectionRef.current !== selection) {
        // The selection was replaced or the editor unmounted before the response
        // arrived. This object was never attached to a saved product row.
        void removeAdminProductVideo(uploaded.storage_path).catch(() => undefined);
        return;
      }
      const current = videoRef.current?.uploadId === draft.uploadId ? videoRef.current : draft;
      const next: ProductVideoDraft = {
        ...current,
        url: uploaded.preview_url,
        storagePath: uploaded.storage_path,
        mimeType: uploaded.mime_type,
        sizeBytes: uploaded.size_bytes,
        uploadStatus: "uploaded",
        uploadError: undefined,
      };
      videoRef.current = next;
      onChange(next);
      onNotice("Video uploaded to private Storage. Save the product to attach it; it is not public yet.");
    } catch (caught) {
      if (!mounted.current || selectionRef.current !== selection) return;
      const message = safeError(caught);
      const current = videoRef.current?.uploadId === draft.uploadId ? videoRef.current : draft;
      const next: ProductVideoDraft = { ...current, uploadStatus: "failed", uploadError: message };
      videoRef.current = next;
      onChange(next);
      onError(`Video upload failed. ${message} The product form is preserved; retry the upload.`);
    } finally {
      endBusy(operation);
    }
  }

  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || disabled || busyRef.current) return;
    const fileError = validateProductVideoFile(file);
    if (fileError) {
      onError(fileError);
      return;
    }
    const current = videoRef.current;
    if (uncertain && (current?.storagePath || savedVideo?.storagePath)) {
      onError(
        "A video upload may already be referenced by an unconfirmed save. Check the product before replacing it.",
      );
      return;
    }
    const previous = current;
    const selection = ++selectionRef.current;
    releaseSelection(previous);
    const draft = {
      ...blankDraft(current || savedVideo, "upload"),
      url: URL.createObjectURL(file),
      file,
      mimeType: file.type,
      sizeBytes: file.size,
      uploadStatus: "uploading" as const,
    };
    setUrlInput("");
    videoRef.current = draft;
    onChange(draft);
    void uploadDraft(draft, selection);
  }

  function chooseUrl() {
    if (disabled || busyRef.current) return;
    const raw = urlInput.trim();
    const urlError = getProductVideoUrlError(raw, "Trusted video URL");
    if (urlError) {
      onError(urlError);
      return;
    }
    const previous = videoRef.current;
    selectionRef.current += 1;
    releaseSelection(previous);
    const next: ProductVideoDraft = {
      ...blankDraft(previous || savedVideo, "url"),
      url: normalizeProductVideoUrl(raw),
      rightsConfirmed: false,
    };
    videoRef.current = next;
    onChange(next);
    setUrlInput("");
  }

  function remove() {
    const current = videoRef.current;
    if (!current || disabled || busyRef.current) return;
    if (uncertain && (current.storagePath || savedVideo?.storagePath)) {
      onError("A video upload may already be referenced by an unconfirmed save. Check the product before removing it.");
      return;
    }
    selectionRef.current += 1;
    releaseSelection(current);
    videoRef.current = null;
    onChange(null);
  }

  async function loadPreview() {
    const current = videoRef.current;
    if (!current?.storagePath || busyRef.current) return;
    const selection = selectionRef.current;
    const path = current.storagePath;
    const operation = beginBusy("preview");
    try {
      const url = await getAdminProductVideoPreview(path);
      if (mounted.current && selectionRef.current === selection && videoRef.current?.storagePath === path) {
        const next = { ...videoRef.current, url };
        videoRef.current = next;
        onPreviewChange(next);
      }
    } catch (caught) {
      if (mounted.current && selectionRef.current === selection) onError(safeError(caught));
    } finally {
      endBusy(operation);
    }
  }

  async function review(status: ProductVideoStatus, active: boolean) {
    const current = videoRef.current;
    if (!current?.id || !productId || dirty || disabled || busyRef.current) return;
    if (status === "approved" && current.sourceType === "url" && !current.rightsConfirmed) {
      onError("Confirm permission for the external video URL before approving it.");
      return;
    }
    const confirmed = window.confirm(
      active
        ? "Approve and activate this demonstration video? It becomes public only while the product is published and the video remains approved and active."
        : "Deactivate this video? Its metadata and private upload will be preserved, but it will no longer be public.",
    );
    if (!confirmed) return;
    const selection = selectionRef.current;
    const videoId = current.id;
    const operation = beginBusy("review");
    try {
      const { error } = await getSupabaseBrowserClient().rpc("nextvo_admin_set_product_video_status", {
        p_video_id: videoId,
        p_status: status,
        p_active: active,
      });
      if (error) throw error;
      if (mounted.current && selectionRef.current === selection && videoRef.current?.id === videoId) {
        const next = { ...videoRef.current, status, active };
        videoRef.current = next;
        onApprovalChange(next);
        onNotice(
          active
            ? "Video approved and activated. Public visibility still requires a published product."
            : "Video deactivated.",
        );
      }
    } catch (caught) {
      if (mounted.current && selectionRef.current === selection)
        onError(`Could not update video approval: ${safeError(caught)}`);
    } finally {
      endBusy(operation);
    }
  }

  const canReview = Boolean(productId && video?.id && !dirty && !disabled && !busy);
  return (
    <section className="card">
      <div className="section-title">
        <div>
          <h2>Demonstration video</h2>
          <small>One optional primary video · extensible video records</small>
        </div>
        <Video size={18} aria-hidden="true" />
      </div>
      <p className="helper">
        Add a trusted public HTTPS video URL or upload an MP4/WebM file up to 100 MB. Uploads stay in private Admin
        Storage; PostgreSQL stores metadata only. Poster and thumbnail URLs are optional.
      </p>
      {uncertain && (
        <div className="notice warn" role="status">
          The previous save outcome is unconfirmed. Reload and check this product before changing or removing its video;
          the form is preserved meanwhile.
        </div>
      )}

      <input
        ref={fileInput}
        type="file"
        accept="video/mp4,video/webm"
        onChange={chooseFile}
        disabled={disabled || busy === "upload"}
        hidden
      />

      {!video ? (
        <div className="stack">
          <button className="button" type="button" onClick={() => fileInput.current?.click()} disabled={disabled}>
            <Upload size={15} /> Choose MP4 or WebM
          </button>
          <div className="actions">
            <input
              className="input"
              type="url"
              value={urlInput}
              disabled={disabled}
              onChange={(event) => setUrlInput(event.target.value)}
              placeholder="https://cdn.example.com/demo.mp4"
              aria-label="Trusted public video URL"
            />
            <button
              className="button"
              type="button"
              onClick={chooseUrl}
              disabled={disabled || busy !== null || !urlInput.trim()}
            >
              <Link2 size={14} /> Add URL
            </button>
          </div>
          {savedVideo && (
            <div className="notice warn">
              No video is currently selected. Saving will remove the saved primary video and deactivate its public
              visibility.
            </div>
          )}
        </div>
      ) : (
        <div className="stack">
          {video.url ? (
            <video
              key={video.url}
              controls
              preload="metadata"
              src={video.url}
              poster={video.posterUrl.trim() || undefined}
              style={{ width: "100%", maxHeight: 360, borderRadius: 10, background: "#000" }}
              aria-label="Demonstration video preview"
            >
              Your browser does not support video playback.
            </video>
          ) : video.storagePath ? (
            <button
              className="button"
              type="button"
              onClick={() => void loadPreview()}
              disabled={disabled || busy !== null}
            >
              {busy === "preview" ? <LoaderCircle size={15} className="spin" /> : <Video size={15} />}
              Load private preview
            </button>
          ) : null}
          <div className="actions">
            <button
              className="button small"
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={disabled || busy === "upload"}
            >
              <Upload size={14} /> Replace video
            </button>
            <button className="button small danger" type="button" onClick={remove} disabled={disabled || busy !== null}>
              <Trash2 size={14} /> Remove
            </button>
          </div>
          <div className="actions">
            <input
              className="input"
              type="url"
              value={urlInput}
              disabled={disabled}
              onChange={(event) => setUrlInput(event.target.value)}
              placeholder="Or replace with a trusted HTTPS video URL"
              aria-label="Replacement trusted public video URL"
            />
            <button
              className="button small"
              type="button"
              onClick={chooseUrl}
              disabled={disabled || busy !== null || !urlInput.trim()}
            >
              <Link2 size={14} /> Use URL
            </button>
          </div>
          {video.uploadStatus === "uploading" && (
            <p className="helper" role="status">
              <LoaderCircle size={14} className="spin" /> Uploading to private Storage…
            </p>
          )}
          {video.uploadError && <div className="notice error">{video.uploadError}</div>}
          {video.uploadStatus === "failed" && video.file && (
            <button
              className="button small"
              type="button"
              disabled={disabled || busy !== null}
              onClick={() => {
                const selection = ++selectionRef.current;
                void uploadDraft(video, selection);
              }}
            >
              <Upload size={14} /> Retry upload
            </button>
          )}
          <div className="form-grid">
            <div className="field full">
              <label htmlFor="video-poster-url">Poster/thumbnail URL (optional)</label>
              <input
                id="video-poster-url"
                className="input"
                type="url"
                value={video.posterUrl}
                disabled={disabled}
                onChange={(event) => update({ posterUrl: event.target.value })}
                placeholder="https://cdn.example.com/poster.jpg"
              />
            </div>
            <div className="field full">
              <label htmlFor="video-thumbnail-url">Separate thumbnail URL (optional)</label>
              <input
                id="video-thumbnail-url"
                className="input"
                type="url"
                value={video.thumbnailUrl}
                disabled={disabled}
                onChange={(event) => update({ thumbnailUrl: event.target.value })}
                placeholder="https://cdn.example.com/thumbnail.jpg"
              />
            </div>
          </div>
          {video.thumbnailUrl && (
            <img
              src={video.thumbnailUrl}
              alt="Video thumbnail preview"
              style={{ maxWidth: 220, maxHeight: 140, borderRadius: 8 }}
            />
          )}
          {video.sourceType === "url" && (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={video.rightsConfirmed}
                disabled={disabled}
                onChange={(event) => update({ rightsConfirmed: event.target.checked })}
              />{" "}
              I confirm this is a trusted, permitted public video URL and I have permission to use it.
            </label>
          )}
          <div className="section-title" style={{ marginTop: 8 }}>
            <span className={`status-badge ${video.status === "approved" && video.active ? "green" : "amber"}`}>
              {video.status} · {video.active ? "active" : "inactive"}
            </span>
          </div>
          {dirty ? (
            <p className="field-note">
              Save the product before changing approval. New or replaced videos start as draft and inactive.
            </p>
          ) : canReview ? (
            <div className="actions">
              {video.status !== "approved" && (
                <button
                  className="button small primary"
                  type="button"
                  onClick={() => void review("approved", true)}
                  disabled={!canReview}
                >
                  <Check size={14} /> Approve & activate
                </button>
              )}
              {video.status === "approved" && video.active && (
                <button
                  className="button small"
                  type="button"
                  onClick={() => void review("approved", false)}
                  disabled={!canReview}
                >
                  Deactivate
                </button>
              )}
              {video.status === "approved" && !video.active && (
                <button
                  className="button small primary"
                  type="button"
                  onClick={() => void review("approved", true)}
                  disabled={!canReview}
                >
                  Activate
                </button>
              )}
              {video.status !== "approved" && (
                <button
                  className="button small ghost"
                  type="button"
                  onClick={() => void review("pending", false)}
                  disabled={!canReview}
                >
                  Send for review
                </button>
              )}
            </div>
          ) : video.id && productId ? (
            <p className="field-note">Save or reload the product before reviewing this video.</p>
          ) : (
            <p className="field-note">Save the product as a draft first, then return here to review the video.</p>
          )}
        </div>
      )}
      <div className="notice" style={{ marginTop: 14 }}>
        <ShieldCheck size={16} />
        <span>
          Only approved, active videos on a published product are exposed through public metadata. Private Storage paths
          and supplier information are never included. Public playback uses a guarded signed-URL redirect.
        </span>
      </div>
    </section>
  );
}
