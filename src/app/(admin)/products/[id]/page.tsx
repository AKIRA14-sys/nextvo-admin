"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ChangeEvent, FormEvent, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Crop,
  Download,
  ExternalLink,
  ImagePlus,
  Link2,
  LoaderCircle,
  PackagePlus,
  Plus,
  Printer,
  QrCode,
  Sparkles,
  Save,
  Trash2,
} from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { STOREFRONT_URL, SUPABASE_CONFIGURED, SUPABASE_URL } from "@/lib/supabase/config";
import { resolveProductStatus, validateSupplierCost } from "@/lib/product-domain";
import {
  analyzeProductImage,
  suggestProductCrop,
  type DetectionConfidence,
  type NormalizedRect,
  type ProductCropOptions,
} from "@/lib/product-image-detection";
import { createStableProductImage, ProductImageFileError } from "@/lib/product-image-file";
import {
  describeImageUploadError,
  getProductCardSourceRegion,
  isProductCardImageUrl,
  MAX_PRODUCT_IMAGE_SOURCE_BYTES,
  prepareProductImages,
  PRODUCT_CARD_IMAGE_SUFFIX,
} from "@/lib/product-image-processing";
import { uploadedImageMatches } from "@/lib/image-upload";
import {
  estimatedGrossProfit,
  PREORDER_MAX_DAYS_DEFAULT,
  PREORDER_MIN_DAYS_DEFAULT,
  totalSupplierCost,
} from "@/lib/preorder";
import { formatMoney, safeError } from "@/lib/format";
import { buildProductQr, downloadQrDataUrl, printQrDataUrl, type ProductQr } from "@/lib/qr";
import { normalizeFeatures, templateForSubcategory } from "@/lib/product-specifications";
import {
  GUIDE_LABELS,
  GUIDE_PLACEHOLDERS,
  formatGuideList,
  mergeGuides,
  parseGuideList,
  readGuides,
  validateGuides,
  type GuideKey,
} from "@/lib/product-guides";
import {
  buildPublicProductAttributes,
  buildSpecificationAttributes,
  mergePreservedProductAttributes,
  readSpecificationDraft,
  type CustomSpecificationDraft,
} from "@/lib/product-editor-data";
import {
  MAX_PRODUCT_BACKGROUND_OPTIONS,
  readStoredProductBackgrounds,
  type ProductBackgroundOption,
  type StoredProductBackground,
} from "@/lib/product-backgrounds";
import {
  PRODUCT_HANDOFF_SESSION_KEY,
  validateProductHandoffPayload,
  type HandoffVariation,
  type ProductHandoff,
} from "@/lib/product-handoff";
import { draftResultMessage, type DraftFieldSummary, type DraftMode } from "@/lib/ai-product-draft";
import {
  buildPreorderRpcConfig,
  isValidPreorderWindow,
  preorderNoticePreview,
  type FulfilmentType,
  getProductSlugError,
  getProductSaveError,
  isProductSaveRollbackError,
  logProductSaveError,
  normalizeProductImageForSave,
  slugifyProduct,
} from "@/lib/product-save";
import { ProductBackgroundEditor } from "@/components/ProductBackgroundEditor";
import { ProductClassificationPanel } from "@/components/ProductClassificationPanel";
import { ProductVideoPanel } from "@/components/ProductVideoPanel";
import {
  getProblemSolvingClassificationError,
  initialProductClassification,
  problemSolvingRpcFields,
  type ProblemSolvingSubcategory,
} from "@/lib/product-classification";
import { removeAdminProductVideo } from "@/lib/product-video-client";
import { buildProductVideoRpcConfig, type ProductVideoDraft } from "@/lib/product-video";

const NEW = "new";
const PRIVATE_METADATA_MIGRATION = "supabase/migrations/20261114125700_nextvo_private_product_source_metadata.sql";
const PRODUCT_SAVE_MIGRATION = "supabase/migrations/20261227215457_nextvo_product_save_transaction_repair.sql";
const CLASSIFICATION_VIDEO_MIGRATION = "supabase/migrations/20261229120000_nextvo_problem_solving_product_video.sql";
type Category = {
  id: string;
  slug: string;
  name: string;
  active: boolean;
  subcategories?: { id: string; slug: string; name: string; active: boolean }[];
};
type Photo = {
  id: string;
  url: string;
  file?: File;
  alt: string;
  sourceUrl?: string;
  cardUrl?: string;
  uploadPath?: string;
  uploadedUrl?: string;
  cardUploadPath?: string;
  cardUploadedUrl?: string;
  cardBackgroundId?: string;
  cropX?: number;
  cropY?: number;
  cropZoom?: number;
  cropMode?: "crop" | "contain";
  cropConfirmed?: boolean;
  cropAnalysisState?: "analysing" | "ready" | "failed";
  cropConfidence?: DetectionConfidence;
  cropReason?: string;
  subjectBounds?: NormalizedRect | null;
  imageWidth?: number;
  imageHeight?: number;
  imageHasTransparency?: boolean;
  backgroundOptions?: ProductBackgroundOption[];
  selectedBackgroundId?: string;
  uploadStatus?: "uploading" | "uploaded" | "failed";
  uploadError?: string;
};
type Variant = { id?: string; label: string; sku: string; price: string; stock: string; options: string };
type ProductForm = {
  name: string;
  slug: string;
  description: string;
  short_description: string;
  category_id: string;
  subcategory_id: string;
  brand: string;
  price: string;
  compare: string;
  stock: string;
  supplier_name: string;
  supplier_url: string;
  supplier_price: string;
  supplier_currency: string;
  local_sourcing_cost: string;
  status: string;
  featured: boolean;
  new_arrival: boolean;
  is_problem_solving: boolean;
  problem_solving_subcategory_id: string;
};

/**
 * Pre-order configuration, kept apart from ProductForm because it has its own validated
 * database contract. It is sent with the product in one transactional RPC; there is no
 * second browser save. `loadedMode` remembers the fulfilment type as it was read, so
 * switching modes can be confirmed as an actual change rather than on every save.
 */
type PreorderDraft = {
  isPreorder: boolean;
  accepting: boolean;
  minDays: string;
  maxDays: string;
  message: string;
  supplierCost: string;
  shippingCost: string;
  loadedMode: FulfilmentType;
};

const initialPreorder: PreorderDraft = {
  isPreorder: false,
  accepting: false,
  minDays: String(PREORDER_MIN_DAYS_DEFAULT),
  maxDays: String(PREORDER_MAX_DAYS_DEFAULT),
  message: "",
  supplierCost: "",
  shippingCost: "",
  loadedMode: "in_stock",
};

const blankVariant: Variant = { label: "", sku: "", price: "", stock: "", options: "" };
const initialForm: ProductForm = {
  name: "",
  slug: "",
  description: "",
  short_description: "",
  category_id: "",
  subcategory_id: "",
  brand: "",
  price: "",
  compare: "",
  stock: "",
  supplier_name: "",
  supplier_url: "",
  supplier_price: "",
  supplier_currency: "NGN",
  local_sourcing_cost: "",
  status: "draft",
  featured: false,
  new_arrival: false,
  ...initialProductClassification(),
};

function parseOptions(value: string) {
  return Object.fromEntries(
    value
      .split(",")
      .map((pair) => pair.trim().split("="))
      .filter((parts) => parts.length >= 2)
      .map(([key, ...rest]) => [key.trim(), rest.join("=").trim()]),
  );
}

function isManagedStorageUrl(value: string) {
  try {
    const image = new URL(value);
    const project = new URL(SUPABASE_URL);
    return image.hostname === project.hostname && image.pathname.includes("/storage/v1/object/public/product-images/");
  } catch {
    return false;
  }
}

type ImageMetadata = {
  sourceUrl?: string;
  cardUrl?: string;
  backgrounds?: StoredProductBackground[];
  selectedBackgroundUrl?: string;
};

function readImageSources(value: unknown): Map<string, ImageMetadata> {
  const sources = new Map<string, ImageMetadata>();
  if (!Array.isArray(value)) return sources;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.image_url !== "string") continue;
    try {
      const image = new URL(entry.image_url);
      if (image.protocol !== "https:") continue;
      const metadata: ImageMetadata = {};
      if (typeof entry.source_url === "string") {
        const source = new URL(entry.source_url);
        if (source.protocol === "https:" && !source.username && !source.password)
          metadata.sourceUrl = source.toString();
      }
      if (typeof entry.card_image_url === "string") {
        const card = new URL(entry.card_image_url);
        if (card.protocol === "https:" && !card.username && !card.password) metadata.cardUrl = card.toString();
      }
      const storedBackgrounds = readStoredProductBackgrounds(entry.background_options, entry.selected_background_url);
      if (storedBackgrounds.backgrounds.length) metadata.backgrounds = storedBackgrounds.backgrounds;
      if (storedBackgrounds.selectedBackgroundUrl)
        metadata.selectedBackgroundUrl = storedBackgrounds.selectedBackgroundUrl;
      if (metadata.sourceUrl || metadata.cardUrl || metadata.backgrounds?.length)
        sources.set(image.toString(), metadata);
    } catch {
      /* malformed private source metadata is ignored */
    }
  }
  return sources;
}

function readVariationHints(value: unknown): HandoffVariation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 40).flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 80) : "";
    const values = Array.isArray(entry.values)
      ? Array.from(
          new Set(
            entry.values
              .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
              .map((value) => value.trim().slice(0, 100)),
          ),
        ).slice(0, 50)
      : [];
    return name && values.length ? [{ name, values }] : [];
  });
}

function readSourceRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === "object" && !Array.isArray(item)),
    )
    .slice(0, 8);
}

function safeSupplierSourceUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

async function readPublicImageFile(urlValue: string, fileName: string): Promise<File> {
  const url = new URL(urlValue);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("The image URL must be public HTTPS without embedded credentials.");
  const response = await fetch(url.toString(), { mode: "cors", credentials: "omit" });
  if (!response.ok)
    throw new Error(
      `Could not read the existing image (HTTP ${response.status}). Re-add the product photo from your phone and retry.`,
    );
  const blob = await response.blob();
  if (blob.size > MAX_PRODUCT_IMAGE_SOURCE_BYTES)
    throw new Error("The existing image is larger than 30 MB. Re-add a smaller copy from your phone.");
  const type = (blob.type || response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/"))
    throw new Error("The existing image response was not an image. Re-add the product photo from your phone.");
  return new File([blob], fileName, { type, lastModified: Date.now() });
}

export default function ProductEditorPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const isNew = id === NEW;
  const router = useRouter();
  const [reloadToken, setReloadToken] = useState(0);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [handoffNotice, setHandoffNotice] = useState("");
  const [privateFieldsReady, setPrivateFieldsReady] = useState(false);
  const [privateSchemaError, setPrivateSchemaError] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [problemSubcategories, setProblemSubcategories] = useState<ProblemSolvingSubcategory[]>([]);
  const [classificationReady, setClassificationReady] = useState(false);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [video, setVideo] = useState<ProductVideoDraft | null>(null);
  const [savedVideo, setSavedVideo] = useState<ProductVideoDraft | null>(null);
  const [videoDirty, setVideoDirty] = useState(false);
  /**
   * The two permanent QR codes (identity + payment). Built from the canonical URLs
   * only — deterministic, never per-buyer, never carrying an amount — and only once the
   * product exists, so a code is never printed for a page that is not saved yet.
   */
  const [productQr, setProductQr] = useState<ProductQr | null>(null);
  const [productQrNotice, setProductQrNotice] = useState<string | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [cropPhotoId, setCropPhotoId] = useState<string | null>(null);
  const [backgroundEditorPhotoId, setBackgroundEditorPhotoId] = useState<string | null>(null);
  const [specificationValues, setSpecificationValues] = useState<Record<string, string>>({});
  const [specificationUnits, setSpecificationUnits] = useState<Record<string, string>>({});
  const [customSpecifications, setCustomSpecifications] = useState<CustomSpecificationDraft[]>([]);
  const [keyFeatures, setKeyFeatures] = useState<string[]>([]);
  // Stored as textarea text rather than arrays: a half-typed line would otherwise be
  // trimmed away on every keystroke.
  const [guideText, setGuideText] = useState<Record<GuideKey, string>>({ whats_in_the_box: "", how_to_use: "" });
  // AI drafting state. `aiResult` holds the last summary until the owner saves or runs
  // again, so the "needs manual entry" count stays visible while they fill the gaps.
  const [aiDrafting, setAiDrafting] = useState(false);
  const [aiResult, setAiResult] = useState<{ message: string; missing: string[]; assumed: string[] } | null>(null);
  // Facts the owner types themselves. This is the only workable input for products with
  // no supplier listing at all: print on demand, anime merchandise, anything designed
  // in-house. It is also the better input for a marketplace listing that says nothing.
  // Text the owner pastes to be read. Kept separate from the product description so a
  // draft can be produced before anything is committed to the form.
  const [aiPaste, setAiPaste] = useState("");
  const [featureInput, setFeatureInput] = useState("");
  const [variationHints, setVariationHints] = useState<HandoffVariation[]>([]);
  const [variantList, setVariantList] = useState<Variant[]>([]);
  const [urlInput, setUrlInput] = useState("");
  const [form, setForm] = useState<ProductForm>(initialForm);
  const qrSlug = useMemo(
    () => (isNew ? "" : form.slug.trim() || slugifyProduct(form.name)),
    [isNew, form.slug, form.name],
  );
  useEffect(() => {
    let cancelled = false;
    if (isNew) {
      setProductQr(null);
      setProductQrNotice("Save the product first — its QR codes are generated from the saved slug.");
      return () => {
        cancelled = true;
      };
    }
    if (!STOREFRONT_URL) {
      setProductQr(null);
      setProductQrNotice("Set NEXT_PUBLIC_STOREFRONT_URL to generate QR codes.");
      return () => {
        cancelled = true;
      };
    }
    if (!qrSlug) {
      setProductQr(null);
      setProductQrNotice("Give the product a name or slug to generate its QR codes.");
      return () => {
        cancelled = true;
      };
    }
    buildProductQr(STOREFRONT_URL, qrSlug)
      .then((value) => {
        if (cancelled) return;
        setProductQr(value);
        setProductQrNotice(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setProductQr(null);
        setProductQrNotice(safeError(error));
      });
    return () => {
      cancelled = true;
    };
  }, [isNew, qrSlug]);
  const [originalSourceData, setOriginalSourceData] = useState<Record<string, unknown>>({});
  const [originalSearchTerms, setOriginalSearchTerms] = useState<string[]>([]);
  const [originalProductIdentity, setOriginalProductIdentity] = useState<{
    id: string;
    slug: string;
    active: boolean;
  } | null>(null);
  const [originalAttributes, setOriginalAttributes] = useState<Record<string, unknown>>({});
  const [externalImagesConfirmed, setExternalImagesConfirmed] = useState(false);
  const [copyingSupplierImages, setCopyingSupplierImages] = useState(false);
  const [uploadProgress, setUploadProgress] = useState({ complete: 0, total: 0, current: "" });
  const [retryAction, setRetryAction] = useState<"draft" | "published" | "current" | null>(null);
  const [preorder, setPreorder] = useState<PreorderDraft>(initialPreorder);

  // Use the shared domain rules so an invalid cost cannot become a NaN or a
  // misleading profit estimate. Explicit zero remains a known cost; blank and
  // invalid inputs retain the repository's unknown-cost semantics.
  const preorderTotalCost = totalSupplierCost(preorder.supplierCost, preorder.shippingCost);
  const preorderSellingPrice = form.price.trim() === "" ? null : Number(form.price);
  const preorderProfit = estimatedGrossProfit(preorderSellingPrice, preorderTotalCost);
  const preorderNotice = preorderNoticePreview(preorder);
  const preorderWindowError =
    preorder.isPreorder && !isValidPreorderWindow(preorder.minDays, preorder.maxDays)
      ? "Enter whole-number delivery estimates: minimum at least 1 and maximum greater than or equal to minimum."
      : "";

  /**
   * Switching fulfilment mode changes what FUTURE orders capture. Existing orders are
   * never rewritten — the snapshot lives on the order item — so the confirmation says
   * exactly that instead of implying history will move.
   */
  function togglePreorder(next: boolean) {
    const nextMode = next ? "pre_order" : "in_stock";
    if (preorder.loadedMode !== nextMode) {
      const confirmed = window.confirm(
        next
          ? "Switch this product to Pre-Order?\n\nFuture orders will capture the delivery window, message and supplier costs shown below. Orders already placed keep the fulfilment type they were placed with."
          : "Switch this product back to In-Stock?\n\nFuture orders will be treated as in-stock. Orders already placed keep the fulfilment type and history they already have.",
      );
      if (!confirmed) return;
    }
    setPreorder((current) => ({
      ...current,
      // Keep the accepting choice independent. The in-stock RPC forces it off in
      // the database, while toggling modes in this form does not erase that choice.
      isPreorder: next,
    }));
  }
  const [processingImages, setProcessingImages] = useState(false);
  const [retryImageSelection, setRetryImageSelection] = useState(false);
  const [saveOutcomeUncertain, setSaveOutcomeUncertain] = useState(false);
  const savingRef = useRef(false);
  // A new product keeps one browser-generated UUID for every retry. The SQL wrapper
  // uses it as the existing products.id idempotency identity; edits always use route id.
  const savedProductIdRef = useRef<string | null>(null);
  const uploadedPathsRef = useRef(new Set<string>());
  const photosRef = useRef<Photo[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    photosRef.current = photos;
  }, [photos]);

  useEffect(
    () => () => {
      for (const photo of photosRef.current) {
        if (photo.url.startsWith("blob:")) URL.revokeObjectURL(photo.url);
        for (const background of photo.backgroundOptions || []) {
          if (background.url.startsWith("blob:")) URL.revokeObjectURL(background.url);
        }
      }
    },
    [],
  );

  const subcategories = useMemo(
    () =>
      categories
        .find((category) => category.id === form.category_id)
        ?.subcategories?.filter((subcategory) => subcategory.active) || [],
    [categories, form.category_id],
  );
  const selectedCategory = categories.find((category) => category.id === form.category_id);
  const selectedSubcategory = selectedCategory?.subcategories?.find(
    (subcategory) => subcategory.id === form.subcategory_id,
  );
  /**
   * Drafts the guides, description and specifications from the imported supplier text.
   *
   * Nothing is written to the database here: the result is placed into the same form
   * state a human would have typed into, and the normal save path still has to run.
   * Fields the listing does not state are left untouched and reported by name.
   */
  async function draftWithAi(mode: DraftMode) {
    if (aiDrafting) return;
    if (!form.name.trim()) {
      setError("Add the product name before drafting, so the AI has something to work from.");
      return;
    }
    // Nothing to read at all: paste mode can still write generic guides from the title
    // and category, which is what "repair an empty product" means.
    const nothingToRead = !aiPaste.trim() && !form.description.trim() && !form.short_description.trim();
    if (mode === "paste" && nothingToRead && !specificationFields.length) {
      setError("Add a description, choose a category, or paste some product text first.");
      return;
    }
    if (mode === "supplier" && !hasSupplierText) {
      setError("There is no imported text on this product. Paste a description instead.");
      return;
    }
    setAiDrafting(true);
    setError("");
    try {
      const response = await fetch("/api/products/ai-draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          // Empty means "use the description already on the product", which is what the
          // owner expects after an import has filled it in.
          pasted_text:
            mode === "paste"
              ? aiPaste.trim() ||
                form.description ||
                // No description anywhere: give the model the little that does exist so
                // it can still produce generic, correct guides for this product type.
                [form.name, form.brand, selectedSubcategory?.name || selectedCategory?.name].filter(Boolean).join(". ")
              : null,
          title: form.name,
          brand: form.brand || null,
          description: form.description || null,
          specifications: Object.fromEntries(
            customSpecifications
              .filter((row) => row.label.trim() && row.value.trim())
              .map((row) => [row.label, row.value]),
          ),
          category_slug: selectedCategory?.slug ?? null,
          subcategory_slug: selectedSubcategory?.slug ?? null,
          fields: specificationFields.map((field) => ({
            key: field.key,
            label: field.label,
            type: field.type,
            unit: field.unit,
            units: field.units,
            options: field.options,
          })),
        }),
      });
      const data = (await response.json()) as {
        draft?: {
          description: string;
          whats_in_the_box: string[];
          how_to_use: string[];
          specifications: { key: string; value: string }[];
        };
        missing?: string[];
        assumed?: string[];
        error?: string;
        request_id?: string;
      };
      if (!response.ok || !data.draft) {
        const reference = data.request_id ? ` Reference: ${data.request_id}.` : "";
        throw new Error((data.error || "The AI draft could not be produced.") + reference);
      }

      const draft = data.draft;
      if (draft.description) change("description", draft.description);
      // Guides are replaced only when the AI found supporting text; an empty answer
      // must not wipe steps the owner already typed.
      if (draft.how_to_use.length)
        setGuideText((current) => ({ ...current, how_to_use: formatGuideList(draft.how_to_use) }));
      if (draft.whats_in_the_box.length)
        setGuideText((current) => ({ ...current, whats_in_the_box: formatGuideList(draft.whats_in_the_box) }));
      if (draft.specifications.length) {
        setSpecificationValues((current) => ({
          ...current,
          ...Object.fromEntries(draft.specifications.map((entry) => [entry.key, entry.value])),
        }));
      }

      const summary: DraftFieldSummary = {
        found: draft.specifications,
        missing: data.missing ?? [],
        descriptionChanged: Boolean(draft.description),
        howToUse: draft.how_to_use,
        boxItems: draft.whats_in_the_box,
      };
      setAiResult({
        message: draftResultMessage(summary, specificationFields.length, mode),
        missing: summary.missing,
        // Only paste mode may state an assumption; the other modes have none to report.
        assumed: data.assumed ?? [],
      });
    } catch (caught) {
      setError(safeError(caught));
    } finally {
      setAiDrafting(false);
    }
  }

  const hasSupplierText = Boolean(form.description.trim() || keyFeatures.length || customSpecifications.length);
  const specificationFields = useMemo(
    () =>
      templateForSubcategory(selectedCategory?.slug, selectedSubcategory?.slug).filter(
        (field) => field.key !== "brand",
      ),
    [selectedCategory?.slug, selectedSubcategory?.slug],
  );
  useEffect(() => {
    if (!specificationFields.length || !customSpecifications.length) return;
    const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
    const consumed = new Set<string>();
    const migrations = customSpecifications.flatMap((row) => {
      const match = specificationFields.find(
        (field) => normalize(field.key) === normalize(row.label) || normalize(field.label) === normalize(row.label),
      );
      if (!match) return [];
      consumed.add(row.id);
      let value = row.value;
      let unit = "";
      if (match.type === "measurement") {
        unit = match.units?.find((candidate) => value.trim().endsWith(` ${candidate}`)) || "";
        if (unit) value = value.trim().slice(0, -unit.length).trim();
      } else if (match.type === "boolean") {
        value = /^(yes|true)$/i.test(value.trim()) ? "true" : /^(no|false)$/i.test(value.trim()) ? "false" : value;
      }
      return [{ key: match.key, value, unit }];
    });
    if (!migrations.length) return;
    setSpecificationValues((current) => ({
      ...current,
      ...Object.fromEntries(migrations.map(({ key, value }) => [key, value])),
    }));
    setSpecificationUnits((current) => ({
      ...current,
      ...Object.fromEntries(migrations.filter((entry) => entry.unit).map(({ key, unit }) => [key, unit])),
    }));
    setCustomSpecifications((current) => current.filter((row) => !consumed.has(row.id)));
  }, [customSpecifications, specificationFields]);
  const externalImageCount = photos.filter((photo) => !isManagedStorageUrl(photo.url) && !photo.file).length;
  const pendingSupplierImages = photos.filter(
    (photo) => photo.sourceUrl && !isManagedStorageUrl(photo.url) && !photo.file,
  );
  const cropPhoto = photos.find((photo) => photo.id === cropPhotoId && photo.file);
  const backgroundEditorPhoto = photos.find((photo) => photo.id === backgroundEditorPhotoId);
  const cropOptions: ProductCropOptions | null = cropPhoto
    ? {
        x: cropPhoto.cropX ?? 0.5,
        y: cropPhoto.cropY ?? 0.5,
        zoom: cropPhoto.cropZoom ?? 1,
        mode: cropPhoto.cropMode ?? "contain",
      }
    : null;
  const cropPreviewRegion =
    cropPhoto?.imageWidth && cropPhoto.imageHeight && cropOptions
      ? getProductCardSourceRegion(cropPhoto.imageWidth, cropPhoto.imageHeight, cropOptions)
      : null;
  const cropPreviewStyle: CSSProperties | undefined =
    cropPhoto && cropPhoto.imageWidth && cropPhoto.imageHeight && cropPreviewRegion?.mode === "crop"
      ? {
          position: "absolute",
          left: `${(-cropPreviewRegion.x / cropPreviewRegion.width) * 100}%`,
          top: `${(-cropPreviewRegion.y / cropPreviewRegion.height) * 100}%`,
          width: `${(cropPhoto.imageWidth / cropPreviewRegion.width) * 100}%`,
          height: `${(cropPhoto.imageHeight / cropPreviewRegion.height) * 100}%`,
          maxWidth: "none",
          maxHeight: "none",
        }
      : undefined;

  useEffect(() => {
    let live = true;
    async function load() {
      if (!SUPABASE_CONFIGURED) {
        setLoading(false);
        return;
      }
      setClassificationReady(false);
      setVideo(null);
      setSavedVideo(null);
      setVideoDirty(false);
      if (!isNew) {
        setLoading(true);
        setOriginalProductIdentity(null);
      }
      const db = getSupabaseBrowserClient();
      const { data: categoryData, error: categoryError } = await db
        .from("categories")
        .select("id,slug,name,active,subcategories(id,slug,name,active)")
        .order("display_order");
      if (!live) return;
      if (categoryError) setError(`Could not read categories: ${safeError(categoryError)}`);
      if (!isNew && (categoryError || !Array.isArray(categoryData))) {
        if (!categoryError)
          setError("Could not read categories; saving is disabled until the catalogue loads completely.");
        setLoading(false);
        return;
      }
      const categoryRows = (categoryData || []) as Category[];
      if (!categoryError) setCategories(categoryRows);

      // Problem-Solving Finds has its own relation and is never appended to the
      // normal categories/subcategories query above.
      const { data: problemData, error: problemError } = await db
        .from("problem_solving_subcategories")
        .select("id,slug,name,active,display_order")
        .order("display_order");
      if (!live) return;
      if (problemError) {
        setClassificationReady(false);
        setError(
          `Could not read Problem-Solving classifications; saving is disabled. Apply ${CLASSIFICATION_VIDEO_MIGRATION}. ${safeError(problemError)}`,
        );
        setLoading(false);
        return;
      }
      setProblemSubcategories((problemData || []) as ProblemSolvingSubcategory[]);
      setClassificationReady(true);

      const { error: privateSchemaCheckError } = await db
        .from("nextvo_admin_product_details")
        .select("local_sourcing_cost_ngn,source_data")
        .limit(0);
      if (!live) return;
      if (privateSchemaCheckError) {
        setPrivateFieldsReady(false);
        setPrivateSchemaError(
          `Apply ${PRIVATE_METADATA_MIGRATION} and ${PRODUCT_SAVE_MIGRATION} to this Supabase project before saving supplier reference details, local sourcing cost or original source records. ${safeError(privateSchemaCheckError)}`,
        );
      } else {
        setPrivateFieldsReady(true);
        setPrivateSchemaError("");
      }
      if (!isNew && privateSchemaCheckError) {
        setLoading(false);
        return;
      }

      if (isNew) {
        setOriginalProductIdentity(null);
        const handoffRequested = new URLSearchParams(window.location.search).get("handoff") === "1";
        if (handoffRequested) {
          let rawDraft: string | null = null;
          try {
            rawDraft = window.sessionStorage.getItem(PRODUCT_HANDOFF_SESSION_KEY);
          } catch {
            /* storage may be disabled */
          }
          try {
            window.sessionStorage.removeItem(PRODUCT_HANDOFF_SESSION_KEY);
          } catch {
            /* consume-once best effort */
          }
          let draft: ProductHandoff | null = null;
          try {
            draft = rawDraft ? validateProductHandoffPayload(JSON.parse(rawDraft)) : null;
          } catch {
            draft = null;
          }
          if (!draft) {
            setError(
              "The shared draft is missing, invalid or expired. Return to the Android app and share a fresh draft; no product was saved.",
            );
          } else {
            const title = draft.product.title || "";
            const firstSource = draft.sources[0];
            setHandoffNotice(
              `Received ${draft.sources.length} supplier source${draft.sources.length === 1 ? "" : "s"}. Review this information and explicitly save an unpublished draft when ready.`,
            );
            setForm({
              ...initialForm,
              name: title,
              slug: slugifyProduct(title),
              description: draft.product.description || "",
              brand: draft.product.brand || "",
              stock: "",
              supplier_name: firstSource?.seller || firstSource?.supplier_host || "",
              supplier_url: firstSource?.url || "",
              supplier_price: draft.product.supplier_reference_price || "",
              supplier_currency: draft.product.supplier_reference_currency || "NGN",
              status: "draft",
            });
            // The importer's pre-order panel arrives with the draft. It only pre-fills:
            // every value is validated again here and by the database before saving.
            const handoffPreorder = draft.product.preorder;
            if (handoffPreorder) {
              setPreorder((current) => ({
                ...current,
                isPreorder: handoffPreorder.fulfilmentType === "pre_order",
                accepting: handoffPreorder.accepting,
                // Blank invalid/missing estimates must be reviewed, not replaced with
                // defaults that could silently become the saved customer promise.
                minDays: handoffPreorder.deliveryMinDays == null ? "" : String(handoffPreorder.deliveryMinDays),
                maxDays: handoffPreorder.deliveryMaxDays == null ? "" : String(handoffPreorder.deliveryMaxDays),
                message: handoffPreorder.preorderMessage ?? "",
                supplierCost: handoffPreorder.supplierCostNgn == null ? "" : String(handoffPreorder.supplierCostNgn),
                shippingCost:
                  handoffPreorder.supplierShippingCostNgn == null
                    ? ""
                    : String(handoffPreorder.supplierShippingCostNgn),
                loadedMode: handoffPreorder.fulfilmentType,
              }));
            }
            setPhotos(
              draft.product.images.map((image) => ({
                id: crypto.randomUUID(),
                url: image,
                sourceUrl: draft.product.image_sources[image] || image,
                alt: title,
              })),
            );
            setKeyFeatures(draft.product.features);
            setCustomSpecifications(
              Object.entries(draft.product.specifications).map(([label, value], index) => ({
                id: `handoff-${index}`,
                label,
                value,
              })),
            );
            setVariationHints(draft.product.variations);
            setVariantList(
              draft.product.sku ? [{ ...blankVariant, label: "Default", sku: draft.product.sku, stock: "" }] : [],
            );
            setOriginalSourceData({
              schema: draft.schema,
              draft_id: draft.draft_id,
              created_at: draft.created_at,
              expires_at: draft.expires_at,
              import_history_id: draft.sources.find((source) => source.history_id)?.history_id || null,
              sources: draft.sources,
              product: draft.product,
            });
          }
        }
        setLoading(false);
        return;
      }

      const { data: product, error: productError } = await db.from("products").select("*").eq("id", id).single();
      if (!live) return;
      if (productError || !product) {
        setError(`Could not load this product: ${safeError(productError)}`);
        setLoading(false);
        return;
      }
      const [detailsResult, imagesResult, variantsResult, videoResult] = await Promise.all([
        db.from("nextvo_admin_product_details").select("*").eq("product_id", id).maybeSingle(),
        db.from("product_images").select("id,image_url,alt_text,sort_order").eq("product_id", id).order("sort_order"),
        db
          .from("product_variants")
          .select("id,label,sku,options,price_ngn,stock_quantity,active")
          .eq("product_id", id)
          .eq("active", true)
          .order("created_at"),
        db
          .from("product_videos")
          .select(
            "id,product_id,source_type,video_url,storage_path,poster_url,thumbnail_url,mime_type,size_bytes,rights_confirmed,status,active,is_primary",
          )
          .eq("product_id", id)
          .eq("is_primary", true)
          .maybeSingle(),
      ]);
      if (!live) return;
      if (
        detailsResult.error ||
        imagesResult.error ||
        variantsResult.error ||
        videoResult.error ||
        !Array.isArray(imagesResult.data) ||
        !Array.isArray(variantsResult.data)
      ) {
        const loadFailure = detailsResult.error || imagesResult.error || variantsResult.error || videoResult.error;
        setError(
          `Could not load all product data; saving is disabled so images, variants, video, descriptions or private details cannot be overwritten with an empty form. Apply ${CLASSIFICATION_VIDEO_MIGRATION} if the video relation is missing: ${safeError(loadFailure)}`,
        );
        setLoading(false);
        return;
      }
      // The save guard uses this identity as proof that the complete related data
      // loaded. Set it only after every read succeeded, never before a partial load.
      setOriginalProductIdentity({ id, slug: product.slug || "", active: product.active === true });
      const details = detailsResult.data || {};
      const attrs = (product.attributes && typeof product.attributes === "object" ? product.attributes : {}) as Record<
        string,
        unknown
      >;
      const productCategory = categoryRows.find((category) => category.id === product.category_id);
      const productSubcategory = productCategory?.subcategories?.find(
        (subcategory) => subcategory.id === product.subcategory_id,
      );
      const productFields = templateForSubcategory(productCategory?.slug, productSubcategory?.slug).filter(
        (field) => field.key !== "brand",
      );
      const specificationDraft = readSpecificationDraft(attrs, productFields);
      const imageSources = readImageSources(details.source_image_urls);
      const imageRows: Photo[] = ((imagesResult.data || []) as Array<{ image_url: string; alt_text: string | null }>)
        .filter((image) => !isProductCardImageUrl(image.image_url))
        .map((image) => {
          const metadata = imageSources.get(image.image_url);
          const backgroundOptions = (metadata?.backgrounds || []).map((background) => ({
            id: crypto.randomUUID(),
            url: background.image_url,
            cardUrl: background.card_image_url,
          }));
          const selectedBackgroundId = backgroundOptions.find(
            (background) => background.url === metadata?.selectedBackgroundUrl,
          )?.id;
          return {
            id: crypto.randomUUID(),
            url: image.image_url,
            sourceUrl: metadata?.sourceUrl,
            cardUrl: metadata?.cardUrl,
            alt: image.alt_text || product.name,
            backgroundOptions,
            selectedBackgroundId,
            cardBackgroundId: selectedBackgroundId,
          };
        });
      if (product.image_url && isProductCardImageUrl(product.image_url)) {
        if (imageRows[0]) imageRows[0].cardUrl = product.image_url;
        else {
          const metadata = [...imageSources.values()].find((entry) => entry.cardUrl === product.image_url);
          imageRows.push({
            id: crypto.randomUUID(),
            url: product.image_url,
            sourceUrl: metadata?.sourceUrl,
            cardUrl: product.image_url,
            alt: product.name,
          });
        }
      } else if (product.image_url && !imageRows.some((image: Photo) => image.url === product.image_url)) {
        const metadata = imageSources.get(product.image_url);
        imageRows.unshift({
          id: crypto.randomUUID(),
          url: product.image_url,
          sourceUrl: metadata?.sourceUrl,
          cardUrl: metadata?.cardUrl,
          alt: product.name,
        });
      }
      setPhotos(imageRows);
      setCropPhotoId(null);
      setOriginalSourceData(
        details.source_data && typeof details.source_data === "object" && !Array.isArray(details.source_data)
          ? (details.source_data as Record<string, unknown>)
          : {},
      );
      const sourceData =
        details.source_data && typeof details.source_data === "object" && !Array.isArray(details.source_data)
          ? (details.source_data as Record<string, unknown>)
          : {};
      const sourceProduct =
        sourceData.product && typeof sourceData.product === "object" && !Array.isArray(sourceData.product)
          ? (sourceData.product as Record<string, unknown>)
          : {};
      const sourceVariations = readVariationHints(sourceProduct.variations);
      setVariationHints(
        sourceVariations.length
          ? sourceVariations
          : readSourceRecords(sourceData.sources).flatMap((source) => readVariationHints(source.variations)),
      );
      setOriginalSearchTerms(Array.isArray(product.search_terms) ? product.search_terms.map(String) : []);
      setOriginalAttributes(attrs);
      setExternalImagesConfirmed(false);
      setForm({
        name: product.name || "",
        slug: product.slug || "",
        description: product.description || "",
        short_description: details.short_description || String(attrs.short_description || ""),
        category_id: product.category_id || "",
        subcategory_id: product.subcategory_id || "",
        brand: product.brand || "",
        price: String(product.price_ngn ?? ""),
        compare: product.compare_at_price_ngn == null ? "" : String(product.compare_at_price_ngn),
        stock: String(product.stock_quantity ?? 0),
        supplier_name: details.supplier_name || "",
        supplier_url: details.supplier_product_url || "",
        supplier_price: details.supplier_price == null ? "" : String(details.supplier_price),
        supplier_currency: details.supplier_currency || "NGN",
        local_sourcing_cost: details.local_sourcing_cost_ngn == null ? "" : String(details.local_sourcing_cost_ngn),
        status: details.status || (product.active ? "published" : "unpublished"),
        featured: product.featured === true,
        new_arrival: product.is_new_arrival === true,
        is_problem_solving: product.is_problem_solving === true,
        problem_solving_subcategory_id: product.problem_solving_subcategory_id || "",
      });
      const loadedMode: FulfilmentType = product.fulfilment_type === "pre_order" ? "pre_order" : "in_stock";
      setPreorder({
        isPreorder: loadedMode === "pre_order",
        // An in-stock row can never be allowed to inherit a stale accepting flag.
        accepting: loadedMode === "pre_order" && product.preorder_enabled === true,
        minDays: String(product.preorder_delivery_min_days ?? PREORDER_MIN_DAYS_DEFAULT),
        maxDays: String(product.preorder_delivery_max_days ?? PREORDER_MAX_DAYS_DEFAULT),
        message: typeof product.preorder_message === "string" ? product.preorder_message : "",
        supplierCost: details.preorder_supplier_cost_ngn == null ? "" : String(details.preorder_supplier_cost_ngn),
        shippingCost:
          details.preorder_supplier_shipping_cost_ngn == null
            ? ""
            : String(details.preorder_supplier_shipping_cost_ngn),
        loadedMode,
      });
      setKeyFeatures(normalizeFeatures(attrs.key_features));
      const guides = readGuides(attrs);
      setGuideText({
        whats_in_the_box: formatGuideList(guides.whats_in_the_box),
        how_to_use: formatGuideList(guides.how_to_use),
      });
      setSpecificationValues(specificationDraft.values);
      setSpecificationUnits(specificationDraft.units);
      setCustomSpecifications(specificationDraft.custom);
      setVariantList(
        (
          (variantsResult.data || []) as Array<{
            id: string;
            label: string;
            sku: string | null;
            price_ngn: number | null;
            stock_quantity: number;
            options: Record<string, unknown>;
          }>
        ).map((variant) => ({
          id: variant.id,
          label: variant.label || "",
          sku: variant.sku || "",
          price: variant.price_ngn == null ? "" : String(variant.price_ngn),
          stock: String(variant.stock_quantity ?? 0),
          options: Object.entries(variant.options || {})
            .map(([key, value]) => `${key}=${value}`)
            .join(", "),
        })),
      );
      const videoRow = videoResult.data as {
        id: string;
        source_type: "url" | "upload";
        video_url: string | null;
        storage_path: string | null;
        poster_url: string | null;
        thumbnail_url: string | null;
        mime_type: string | null;
        size_bytes: number | null;
        rights_confirmed: boolean;
        status: ProductVideoDraft["status"];
        active: boolean;
      } | null;
      const loadedVideo: ProductVideoDraft | null = videoRow
        ? {
            id: videoRow.id,
            sourceType: videoRow.source_type,
            url: videoRow.source_type === "url" ? videoRow.video_url || "" : "",
            storagePath: videoRow.storage_path || undefined,
            mimeType: videoRow.mime_type || "",
            sizeBytes: Number(videoRow.size_bytes || 0),
            posterUrl: videoRow.poster_url || "",
            thumbnailUrl: videoRow.thumbnail_url || "",
            rightsConfirmed: videoRow.rights_confirmed === true,
            status: videoRow.status || "draft",
            active: videoRow.active === true,
            uploadId: crypto.randomUUID(),
          }
        : null;
      setVideo(loadedVideo);
      setSavedVideo(loadedVideo);
      setVideoDirty(false);
      setLoading(false);
    }
    void load();
    return () => {
      live = false;
    };
  }, [id, isNew, reloadToken]);

  function change<K extends keyof ProductForm>(key: K, value: ProductForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function changeVideo(next: ProductVideoDraft | null) {
    setVideo(next);
    setVideoDirty(true);
  }

  function previewVideo(next: ProductVideoDraft) {
    setVideo(next);
    // Loading a signed Admin preview must not mark the saved metadata as dirty.
    setSavedVideo((current) => (videoDirty ? current : next));
  }

  function approvalVideo(next: ProductVideoDraft) {
    setVideo(next);
    setSavedVideo(next);
    setVideoDirty(false);
  }

  function preserveSpecificationsBeforeCategoryChange() {
    const previousValues = specificationFields.flatMap((field) => {
      const value = specificationValues[field.key]?.trim();
      if (!value) return [];
      const unit = specificationUnits[field.key]?.trim() || field.unit || "";
      const formatted = field.type === "measurement" && unit ? `${value} ${unit}` : value;
      return [{ id: crypto.randomUUID(), label: field.label, value: formatted }];
    });
    setCustomSpecifications((current) => {
      const existing = new Set(current.map((row) => row.label.toLowerCase().replace(/[^a-z0-9]/g, "")));
      return [
        ...current,
        ...previousValues.filter((row) => {
          const key = row.label.toLowerCase().replace(/[^a-z0-9]/g, "");
          if (existing.has(key)) return false;
          existing.add(key);
          return true;
        }),
      ];
    });
    setSpecificationValues({});
    setSpecificationUnits({});
  }

  function changeCategory(categoryId: string) {
    preserveSpecificationsBeforeCategoryChange();
    change("category_id", categoryId);
    change("subcategory_id", "");
  }

  function changeSubcategory(subcategoryId: string) {
    preserveSpecificationsBeforeCategoryChange();
    change("subcategory_id", subcategoryId);
  }

  function addFeature() {
    const feature = featureInput.trim();
    if (!feature) return;
    setKeyFeatures((current) => normalizeFeatures([...current, feature]));
    setFeatureInput("");
  }

  function addVariationHintAsVariants(hint: HandoffVariation) {
    const additions = hint.values.slice(0, 20).map((value) => ({
      ...blankVariant,
      label: value,
      options: `${hint.name}=${value}`,
    }));
    setVariantList((current) => [...current, ...additions]);
  }

  function addFiles(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files || []);
    if (!selected.length) return;

    const acceptedTypes = ["image/jpeg", "image/png", "image/webp", "image/avif"];
    const acceptedExtensions = /\.(jpe?g|png|webp|avif)$/i;
    const existingKeys = new Set(
      photos
        .filter((photo) => photo.file)
        .map((photo) => `${photo.file?.name}:${photo.file?.size}:${photo.file?.lastModified}`),
    );
    const candidates: File[] = [];
    const failures: string[] = [];
    let canRetrySelection = false;

    for (const file of selected) {
      const typeCanBeSniffed = !file.type || file.type === "application/octet-stream";
      const supportedType =
        acceptedTypes.includes(file.type) || (typeCanBeSniffed && acceptedExtensions.test(file.name));
      if (file.size > MAX_PRODUCT_IMAGE_SOURCE_BYTES) {
        failures.push(`${file.name}: Reading selected image failed. Source images must be 30 MB or smaller.`);
        canRetrySelection = true;
        continue;
      }
      if (!file.size || !supportedType) {
        failures.push(`${file.name}: Reading selected image failed. Choose a non-empty JPEG, PNG, WebP or AVIF image.`);
        canRetrySelection = true;
        continue;
      }
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (existingKeys.has(key)) {
        failures.push(`${file.name}: Duplicate file selection skipped.`);
        continue;
      }
      existingKeys.add(key);
      candidates.push(file);
    }

    setFileInputKey((key) => key + 1);
    setRetryImageSelection(canRetrySelection);
    setError(failures.join(" "));
    if (!candidates.length) return;

    setProcessingImages(true);
    void (async () => {
      // Read, copy and decode one image at a time to avoid a burst of full-size phone images in memory.
      while (candidates.length) {
        const selectedFile = candidates.shift()!;
        try {
          const stableFile = await createStableProductImage(selectedFile);
          const { estimate, width, height, hasTransparency } = await analyzeProductImage(stableFile);
          const suggestion = suggestProductCrop(estimate.bounds, estimate.confidence, width, height);
          const photo: Photo = {
            id: crypto.randomUUID(),
            url: URL.createObjectURL(stableFile),
            file: stableFile,
            alt: form.name || stableFile.name,
            cropX: suggestion.x,
            cropY: suggestion.y,
            cropZoom: suggestion.zoom,
            cropMode: suggestion.mode,
            cropConfirmed: estimate.confidence === "high",
            cropAnalysisState: "ready",
            cropConfidence: estimate.confidence,
            cropReason: estimate.reason,
            subjectBounds: estimate.bounds,
            imageWidth: width,
            imageHeight: height,
            imageHasTransparency: hasTransparency,
          };
          setPhotos((current) => [...current, photo]);
          setCropPhotoId((current) => current ?? photo.id);
        } catch (caught) {
          const stage = caught instanceof ProductImageFileError ? "Reading selected image" : "Analysing image";
          const detail = caught instanceof Error ? caught.message : String(caught);
          failures.push(`${selectedFile.name}: ${stage} failed. ${detail} Select the image again to retry.`);
          canRetrySelection = true;
        }
      }
      setRetryImageSelection(canRetrySelection);
      setError(failures.join(" "));
      setProcessingImages(false);
    })();
  }

  function movePhoto(index: number, step: number) {
    setPhotos((items) => {
      const next = [...items];
      const target = index + step;
      if (target < 0 || target >= next.length) return items;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  async function addBackground(photoId: string, file: File) {
    const photo = photos.find((item) => item.id === photoId);
    if (!photo || saving || processingImages) return;
    if ((photo.backgroundOptions || []).length >= MAX_PRODUCT_BACKGROUND_OPTIONS) {
      setError(`Each product image can have up to ${MAX_PRODUCT_BACKGROUND_OPTIONS} background choices.`);
      return;
    }
    setProcessingImages(true);
    setError("");
    try {
      const prepared = await prepareProductImages(file, { x: 0.5, y: 0.5, zoom: 1, mode: "crop" });
      const background: ProductBackgroundOption = {
        id: crypto.randomUUID(),
        url: URL.createObjectURL(prepared.original),
        file: prepared.original,
        cardFile: prepared.card,
      };
      setPhotos((current) =>
        current.map((item) =>
          item.id === photoId ? { ...item, backgroundOptions: [...(item.backgroundOptions || []), background] } : item,
        ),
      );
    } catch (caught) {
      setError(`Background “${file.name}” could not be prepared. ${safeError(caught)}`);
    } finally {
      setProcessingImages(false);
    }
  }

  function selectBackground(photoId: string, backgroundId?: string) {
    if (saving) return;
    setPhotos((current) =>
      current.map((photo) => (photo.id === photoId ? { ...photo, selectedBackgroundId: backgroundId } : photo)),
    );
    setError("");
  }

  async function removeBackground(photoId: string, backgroundId: string) {
    const photo = photos.find((item) => item.id === photoId);
    const background = photo?.backgroundOptions?.find((item) => item.id === backgroundId);
    if (!photo || !background || saving) return;
    const uploadedPaths = [background.uploadPath, background.cardUploadPath].filter((path): path is string =>
      Boolean(path),
    );
    if (saveOutcomeUncertain && uploadedPaths.length) {
      setError(
        "This background upload may already be referenced by a save without a confirmed response. Check the product record or retry the save before removing it.",
      );
      return;
    }
    if (uploadedPaths.length) {
      const { error: removeError } = await getSupabaseBrowserClient()
        .storage.from("product-images")
        .remove(uploadedPaths);
      if (removeError) {
        setError(`Could not remove the temporary background. ${describeImageUploadError(removeError)}`);
        return;
      }
      for (const path of uploadedPaths) uploadedPathsRef.current.delete(path);
    }
    if (background.url.startsWith("blob:")) URL.revokeObjectURL(background.url);
    setPhotos((current) =>
      current.map((item) =>
        item.id === photoId
          ? {
              ...item,
              backgroundOptions: (item.backgroundOptions || []).filter((option) => option.id !== backgroundId),
              selectedBackgroundId: item.selectedBackgroundId === backgroundId ? undefined : item.selectedBackgroundId,
            }
          : item,
      ),
    );
    setError("");
  }

  async function removePhoto(index: number) {
    const removed = photos[index];
    if (!removed) return;
    const backgroundPaths = (removed.backgroundOptions || []).flatMap((background) => [
      background.uploadPath,
      background.cardUploadPath,
    ]);
    if (saveOutcomeUncertain && (removed.uploadPath || removed.cardUploadPath || backgroundPaths.some(Boolean))) {
      setError(
        "This upload may already be referenced by a save without a confirmed response. Check the product record or retry the save before removing this image.",
      );
      return;
    }
    const uploadedPaths = [removed.uploadPath, removed.cardUploadPath, ...backgroundPaths].filter(
      (path): path is string => Boolean(path),
    );
    if (uploadedPaths.length) {
      const { error: removeError } = await getSupabaseBrowserClient()
        .storage.from("product-images")
        .remove(uploadedPaths);
      if (removeError) {
        setError(`Could not remove the temporary image. ${describeImageUploadError(removeError)}`);
        return;
      }
      for (const path of uploadedPaths) uploadedPathsRef.current.delete(path);
    }
    if (removed.url.startsWith("blob:")) URL.revokeObjectURL(removed.url);
    for (const background of removed.backgroundOptions || []) {
      if (background.url.startsWith("blob:")) URL.revokeObjectURL(background.url);
    }
    setPhotos((items) => items.filter((photo) => photo.id !== removed.id));
    if (cropPhotoId === removed.id) setCropPhotoId(null);
    if (backgroundEditorPhotoId === removed.id) setBackgroundEditorPhotoId(null);
    setError("");
  }

  function addUrl() {
    try {
      const imageUrl = new URL(urlInput.trim());
      if (imageUrl.protocol !== "https:" || imageUrl.username || imageUrl.password) throw new Error();
      if (photos.some((photo) => photo.url === imageUrl.toString())) {
        setError("That image URL is already in the product gallery.");
        return;
      }
      setPhotos((previous) => [...previous, { id: crypto.randomUUID(), url: imageUrl.toString(), alt: form.name }]);
      setUrlInput("");
      setError("");
      setExternalImagesConfirmed(false);
    } catch {
      setError("Image URL must be a valid public HTTPS URL.");
    }
  }

  async function copySupplierImagesToStorage() {
    if (!pendingSupplierImages.length || copyingSupplierImages || saving) return;
    if (!externalImagesConfirmed) {
      setError(
        "Confirm that you have permission to reuse the selected supplier images before copying them into NEXTVO Storage.",
      );
      return;
    }
    setCopyingSupplierImages(true);
    setError("");
    const failures: string[] = [];
    for (const photo of pendingSupplierImages) {
      try {
        const sourceUrl = photo.sourceUrl || photo.url;
        const response = await fetch("/api/import/image", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: sourceUrl, rightsConfirmed: true }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Image copy failed.");
        if (typeof data.image_url !== "string" || !isManagedStorageUrl(data.image_url))
          throw new Error("The image copy did not return a NEXTVO Storage URL.");
        setPhotos((current) =>
          current.map((item) => (item.id === photo.id ? { ...item, url: data.image_url, sourceUrl } : item)),
        );
      } catch (caught) {
        failures.push(`${photo.sourceUrl || photo.url}: ${safeError(caught)}`);
      }
    }
    setCopyingSupplierImages(false);
    setExternalImagesConfirmed(false);
    if (failures.length)
      setError(
        `Some supplier images were not copied. They remain unsaved and can be retried or removed. ${failures.join("; ")}`,
      );
  }

  async function uploadFiles() {
    const db = getSupabaseBrowserClient();
    const {
      data: { user },
      error: authError,
    } = await db.auth.getUser();
    if (authError)
      throw new Error(`Could not verify the administrator sign-in. ${describeImageUploadError(authError)}`);
    if (!user)
      throw new Error(
        "Your administrator sign-in is missing or expired. Sign in again, then retry; the form and selected images are kept.",
      );
    const workPhotos = photos.filter(
      (photo) =>
        photo.file ||
        photo.selectedBackgroundId ||
        photo.cardBackgroundId ||
        (photo.backgroundOptions || []).some((background) => background.file),
    );
    const output: Photo[] = [];
    setUploadProgress({ complete: 0, total: workPhotos.length, current: "" });
    let complete = 0;

    async function uploadAsset(path: string, file: File): Promise<string> {
      uploadedPathsRef.current.add(path);
      const { error: uploadError } = await db.storage.from("product-images").upload(path, file, {
        upsert: false,
        cacheControl: "31536000",
        contentType: file.type,
      });
      if (uploadError) {
        const duplicate =
          Number((uploadError as { statusCode?: unknown }).statusCode) === 409 ||
          /already exists|duplicate/i.test(safeError(uploadError));
        if (duplicate) {
          // Reuse a stable path when a previous request stored the object but its response was lost.
          const { data: existing, error: verifyError } = await db.storage.from("product-images").download(path);
          if (verifyError || !existing) throw uploadError;
          if (!(await uploadedImageMatches(file, existing))) {
            throw new Error(
              "An image already exists at this stable upload path, but it does not match the selected file. Remove the duplicate selection or choose a different image before retrying; no mismatched image was saved.",
            );
          }
        } else {
          throw uploadError;
        }
      }
      return db.storage.from("product-images").getPublicUrl(path).data.publicUrl;
    }

    for (const photo of photos) {
      const backgroundOptions = [...(photo.backgroundOptions || [])];
      let currentFile = photo.file;
      let originalUrl = photo.uploadedUrl || photo.url;
      let cardUrl = photo.cardUploadedUrl || photo.cardUrl;
      const needsCard = currentFile
        ? !(photo.uploadedUrl && photo.cardUploadedUrl && photo.cardBackgroundId === photo.selectedBackgroundId)
        : Boolean(
            photo.cardBackgroundId !== photo.selectedBackgroundId &&
            (photo.cardBackgroundId || photo.selectedBackgroundId),
          );
      const hasWork = Boolean(currentFile || needsCard || backgroundOptions.some((background) => background.file));
      if (!hasWork) {
        output.push({ ...photo, backgroundOptions });
        continue;
      }
      setUploadProgress({
        complete,
        total: workPhotos.length,
        current:
          backgroundOptions.find((background) => background.file)?.file?.name ||
          photo.file?.name ||
          photo.alt ||
          "Product image",
      });
      let failureStage = "Preparing background options";
      try {
        for (let index = 0; index < backgroundOptions.length; index += 1) {
          const background = backgroundOptions[index];
          if (!background.file || !background.cardFile) continue;
          const originalExtension = background.file.name.split(".").pop()?.toLowerCase() || "webp";
          const cardExtension = background.cardFile.name.split(".").pop()?.toLowerCase() || "webp";
          const originalPath =
            background.uploadPath || `${user.id}/${photo.id}-background-${background.id}.${originalExtension}`;
          const backgroundCardPath =
            background.cardUploadPath ||
            `${user.id}/${photo.id}-background-${background.id}${PRODUCT_CARD_IMAGE_SUFFIX}.${cardExtension}`;
          let backgroundUrl = background.uploadedUrl;
          let backgroundCardUrl = background.cardUploadedUrl;
          if (!backgroundUrl) {
            failureStage = "Uploading background image";
            setPhotos((current) =>
              current.map((item) =>
                item.id === photo.id
                  ? {
                      ...item,
                      backgroundOptions: (item.backgroundOptions || []).map((option) =>
                        option.id === background.id ? { ...option, uploadPath: originalPath } : option,
                      ),
                    }
                  : item,
              ),
            );
            backgroundUrl = await uploadAsset(originalPath, background.file);
          }
          if (!backgroundCardUrl) {
            failureStage = "Uploading 4:3 background preview";
            setPhotos((current) =>
              current.map((item) =>
                item.id === photo.id
                  ? {
                      ...item,
                      backgroundOptions: (item.backgroundOptions || []).map((option) =>
                        option.id === background.id
                          ? {
                              ...option,
                              uploadPath: originalPath,
                              uploadedUrl: backgroundUrl,
                              cardUploadPath: backgroundCardPath,
                            }
                          : option,
                      ),
                    }
                  : item,
              ),
            );
            backgroundCardUrl = await uploadAsset(backgroundCardPath, background.cardFile);
          }
          backgroundOptions[index] = {
            ...background,
            uploadPath: originalPath,
            uploadedUrl: backgroundUrl,
            cardUploadPath: backgroundCardPath,
            cardUploadedUrl: backgroundCardUrl,
          };
          setPhotos((current) =>
            current.map((item) =>
              item.id === photo.id
                ? { ...item, backgroundOptions: backgroundOptions.map((option) => ({ ...option })) }
                : item,
            ),
          );
        }

        const currentBackground = backgroundOptions.find((background) => background.id === photo.selectedBackgroundId);
        if (needsCard) {
          if (!currentFile) currentFile = await readPublicImageFile(photo.url, `${photo.id}-product-image`);
          let backgroundFile: File | undefined;
          if (currentBackground) {
            if (currentBackground.cardFile) backgroundFile = currentBackground.cardFile;
            else if (currentBackground.cardUrl || currentBackground.url) {
              backgroundFile = await readPublicImageFile(
                currentBackground.cardUrl || currentBackground.url,
                `${currentBackground.id}-background-card`,
              );
            }
          }
          const prepared = await prepareProductImages(
            currentFile,
            currentBackground
              ? { x: 0.5, y: 0.5, zoom: 1, mode: "contain" }
              : {
                  x: photo.cropX ?? 0.5,
                  y: photo.cropY ?? 0.5,
                  zoom: photo.cropZoom ?? 1,
                  mode: photo.cropMode ?? "contain",
                },
            backgroundFile,
          );
          if (photo.file) {
            const originalExtension = prepared.original.name.split(".").pop()?.toLowerCase() || "webp";
            const originalPath = photo.uploadPath || `${user.id}/${photo.id}-original.${originalExtension}`;
            if (!photo.uploadedUrl) {
              failureStage = "Uploading original image";
              setPhotos((current) =>
                current.map((item) =>
                  item.id === photo.id
                    ? { ...item, uploadPath: originalPath, uploadStatus: "uploading", uploadError: undefined }
                    : item,
                ),
              );
              originalUrl = await uploadAsset(originalPath, prepared.original);
            }
          }

          const cardExtension = prepared.card.name.split(".").pop()?.toLowerCase() || "webp";
          const canReuseCard = photo.cardUploadedUrl && photo.cardBackgroundId === photo.selectedBackgroundId;
          const cardPath =
            canReuseCard && photo.cardUploadPath
              ? photo.cardUploadPath
              : `${user.id}/${photo.id}${currentBackground ? `-bg-${currentBackground.id}` : ""}${PRODUCT_CARD_IMAGE_SUFFIX}.${cardExtension}`;
          if (!canReuseCard) {
            failureStage = "Uploading card rendition";
            setPhotos((current) =>
              current.map((item) =>
                item.id === photo.id
                  ? {
                      ...item,
                      uploadPath: item.file
                        ? item.uploadPath ||
                          `${user.id}/${item.id}-original.${prepared.original.name.split(".").pop()?.toLowerCase() || "webp"}`
                        : item.uploadPath,
                      uploadedUrl: item.uploadedUrl || (item.file ? originalUrl : undefined),
                      cardUploadPath: cardPath,
                      uploadStatus: "uploading",
                      uploadError: undefined,
                    }
                  : item,
              ),
            );
            cardUrl = await uploadAsset(cardPath, prepared.card);
          }
          const originalExtension = photo.file
            ? prepared.original.name.split(".").pop()?.toLowerCase() || "webp"
            : undefined;
          const originalPath = photo.file
            ? photo.uploadPath || `${user.id}/${photo.id}-original.${originalExtension}`
            : undefined;
          output.push({
            ...photo,
            url: originalUrl,
            file: undefined,
            uploadPath: originalPath,
            uploadedUrl: photo.file ? originalUrl : undefined,
            cardUrl,
            cardUploadPath: cardPath,
            cardUploadedUrl: cardUrl,
            cardBackgroundId: photo.selectedBackgroundId,
            backgroundOptions,
            uploadStatus: "uploaded",
            uploadError: undefined,
          });
          setPhotos((current) =>
            current.map((item) =>
              item.id === photo.id
                ? {
                    ...item,
                    uploadPath: originalPath,
                    uploadedUrl: photo.file ? originalUrl : undefined,
                    cardUploadPath: cardPath,
                    cardUploadedUrl: cardUrl,
                    cardBackgroundId: photo.selectedBackgroundId,
                    backgroundOptions: backgroundOptions.map((option) => ({ ...option })),
                    uploadStatus: "uploaded",
                    uploadError: undefined,
                  }
                : item,
            ),
          );
        } else {
          output.push({ ...photo, backgroundOptions });
        }
        complete += 1;
        setUploadProgress({ complete, total: workPhotos.length, current: "" });
      } catch (caught) {
        const stage = caught instanceof ProductImageFileError ? "Reading selected image or background" : failureStage;
        const detail = stage.startsWith("Uploading") ? describeImageUploadError(caught) : safeError(caught);
        const reason = `${stage} failed. ${detail}`;
        setPhotos((current) =>
          current.map((item) =>
            item.id === photo.id ? { ...item, uploadStatus: "failed", uploadError: reason } : item,
          ),
        );
        throw new Error(
          `Image “${photo.file?.name || photo.alt || "product photo"}”: ${reason} Use the retry button to continue without losing the product form, photos or background choices.`,
        );
      }
    }
    return { photos: output };
  }

  async function save(action: "draft" | "published" | "current", event?: FormEvent) {
    event?.preventDefault();
    if (savingRef.current) return;
    if (copyingSupplierImages) {
      setError("Wait for supplier images to finish copying into NEXTVO Storage before saving.");
      return;
    }
    if (!isNew && originalProductIdentity?.id !== id) {
      setError(
        "Wait for this product to finish loading before saving. Your current form has not been sent to another product.",
      );
      return;
    }
    if (!privateFieldsReady) {
      setError(
        `Apply ${PRIVATE_METADATA_MIGRATION} and ${PRODUCT_SAVE_MIGRATION} to this Supabase project before saving; this editor requires the private metadata and transactional save functions.`,
      );
      return;
    }
    if (!classificationReady) {
      setError(
        `Apply ${CLASSIFICATION_VIDEO_MIGRATION} and reload before saving product classification or video changes.`,
      );
      return;
    }
    if (processingImages) {
      setError(
        "Wait for selected images to finish reading and analysis. Your product details and successfully checked images remain in the form.",
      );
      return;
    }
    setError("");
    setSuccess("");
    if (!form.name.trim()) {
      setError("Product name is required.");
      return;
    }
    if (!form.price.trim()) {
      setError("Enter a valid NGN selling price.");
      return;
    }
    const price = Number(form.price);
    const stock = Number(form.stock);
    const compare = form.compare.trim() ? Number(form.compare) : null;
    if (!Number.isFinite(price) || price < 0) {
      setError("Enter a valid NGN selling price.");
      return;
    }
    if (compare !== null && (!Number.isFinite(compare) || compare < price)) {
      setError("Compare-at price must be a valid NGN amount greater than or equal to the selling price.");
      return;
    }
    if (!form.stock.trim() || !Number.isInteger(stock) || stock < 0) {
      setError(
        "Confirm a non-negative whole-number stock quantity before saving. Source availability is not treated as NEXTVO stock.",
      );
      return;
    }
    if (!form.category_id) {
      setError("Choose a department before saving.");
      return;
    }
    if (form.subcategory_id && !subcategories.some((subcategory) => subcategory.id === form.subcategory_id)) {
      setError("Choose a subcategory from the selected department, or clear the subcategory.");
      return;
    }
    let supplierCost: ReturnType<typeof validateSupplierCost>;
    try {
      supplierCost = validateSupplierCost(form.supplier_price, form.supplier_currency);
    } catch (caught) {
      setError(safeError(caught));
      return;
    }
    const localCost = form.local_sourcing_cost.trim() ? Number(form.local_sourcing_cost) : null;
    if (localCost !== null && (!Number.isFinite(localCost) || localCost < 0)) {
      setError("Local sourcing cost must be a non-negative NGN amount or left blank.");
      return;
    }
    if (form.supplier_url) {
      try {
        const supplierUrl = new URL(form.supplier_url);
        if (!["http:", "https:"].includes(supplierUrl.protocol) || supplierUrl.username || supplierUrl.password)
          throw new Error();
      } catch {
        setError("Supplier product URL must be a valid HTTP(S) address without embedded credentials.");
        return;
      }
    }
    const chosenStatus = resolveProductStatus(action, form.status, isNew);
    const classificationError = getProblemSolvingClassificationError(
      form,
      problemSubcategories.filter((row) => row.active).map((row) => row.id),
      chosenStatus === "published",
    );
    if (classificationError) {
      setError(classificationError);
      return;
    }
    const publishedSlugLocked = !isNew && originalProductIdentity?.id === id && originalProductIdentity.active === true;
    const requestedSlug = publishedSlugLocked ? form.slug.trim() : slugifyProduct(form.slug || form.name);
    if (publishedSlugLocked && requestedSlug !== originalProductIdentity.slug) {
      setError(
        "A published product keeps its existing URL slug. Restore the original slug before saving; no public URL was changed.",
      );
      return;
    }
    const slug = publishedSlugLocked ? originalProductIdentity.slug : requestedSlug;
    const slugError = publishedSlugLocked ? null : getProductSlugError(requestedSlug);
    if (slugError) {
      setError(slugError);
      return;
    }
    let preorderConfig: ReturnType<typeof buildPreorderRpcConfig>;
    try {
      preorderConfig = buildPreorderRpcConfig(preorder);
    } catch (caught) {
      setError(safeError(caught));
      return;
    }
    let videoRpcConfig: ReturnType<typeof buildProductVideoRpcConfig>;
    try {
      videoRpcConfig = buildProductVideoRpcConfig(video, savedVideo, videoDirty);
    } catch (caught) {
      setError(safeError(caught));
      return;
    }
    if (externalImageCount > 0 && !externalImagesConfirmed) {
      setError(
        "Confirm that externally hosted image URLs are permitted and may become unavailable, or copy permitted images into Storage.",
      );
      return;
    }
    if (pendingSupplierImages.length > 0) {
      setError(
        "Copy each selected supplier image into NEXTVO Storage or remove it before saving. Supplier image URLs are never stored as permanent product photos.",
      );
      return;
    }
    const analysingPhoto = photos.find((photo) => photo.file && photo.cropAnalysisState === "analysing");
    if (analysingPhoto) {
      setCropPhotoId(analysingPhoto.id);
      setError(
        "Wait for the local image review to finish before saving. Your selected photos and product details are still in the form.",
      );
      return;
    }
    const unconfirmedCrop = photos.find((photo) => photo.file && !photo.cropConfirmed);
    if (unconfirmedCrop) {
      setCropPhotoId(unconfirmedCrop.id);
      setError("Review and confirm every suggested crop, or choose the full-photo fit, before saving.");
      return;
    }
    let publicAttributes: Record<string, unknown>;
    try {
      const structuredSpecifications = buildSpecificationAttributes(
        specificationFields,
        specificationValues,
        specificationUnits,
        customSpecifications,
      );
      // The save RPC replaces products.attributes wholesale, so merged output is
      // what protects storefront-curated keys and typed values the editor does
      // not render. Without this, editing only the price silently rewrote them.
      const guides = {
        whats_in_the_box: parseGuideList(guideText.whats_in_the_box),
        how_to_use: parseGuideList(guideText.how_to_use),
      };
      const guideIssue = validateGuides(guides);
      if (guideIssue) throw new Error(guideIssue);
      publicAttributes = mergeGuides(
        mergePreservedProductAttributes(
          originalAttributes,
          buildPublicProductAttributes(form.short_description, keyFeatures, structuredSpecifications),
        ),
        guides,
      );
    } catch (caught) {
      setError(safeError(caught));
      return;
    }

    setRetryAction(action);
    savingRef.current = true;
    setSaving(true);
    let phase: "before-upload" | "uploading" | "ready-to-save" | "saving" | "save-response" = "before-upload";
    let saveCommitted = false;
    let databaseErrorKnown = false;
    const db = getSupabaseBrowserClient();
    try {
      let productId = id;
      if (isNew) {
        if (!savedProductIdRef.current) {
          if (typeof globalThis.crypto?.randomUUID !== "function") {
            throw new Error("This browser cannot create a stable product ID. Use a current browser and retry.");
          }
          savedProductIdRef.current = globalThis.crypto.randomUUID();
        }
        productId = savedProductIdRef.current;
      }
      const { data: duplicate, error: slugCheckError } = await db
        .from("products")
        .select("id,name")
        .eq("slug", slug)
        .neq("id", productId)
        .maybeSingle();
      if (slugCheckError)
        throw new Error(`Could not confirm slug uniqueness; no changes were saved. ${safeError(slugCheckError)}`);
      if (duplicate) {
        setError(
          saveOutcomeUncertain && isNew
            ? `A product with this slug already exists (“${duplicate.name}”). It may be the result of the previous attempt. Open that product from the Products page to continue; no new product was created.`
            : `That product URL slug is already used by “${duplicate.name}”. Choose another slug.`,
        );
        return;
      }

      phase = "uploading";
      const uploaded = await uploadFiles();
      const uploadedPhotos = uploaded.photos.map((photo) => normalizeProductImageForSave(photo));
      phase = "ready-to-save";
      setUploadProgress({ complete: 0, total: 0, current: "" });
      const product = {
        id: productId,
        slug,
        name: form.name.trim(),
        description: form.description.trim(),
        brand: form.brand.trim() || null,
        price_ngn: price,
        compare_at_price_ngn: compare,
        currency_code: "NGN",
        category_id: form.category_id,
        subcategory_id: form.subcategory_id || null,
        image_url:
          uploadedPhotos[0]?.cardUploadedUrl ||
          uploadedPhotos[0]?.cardUrl ||
          uploadedPhotos[0]?.uploadedUrl ||
          uploadedPhotos[0]?.url ||
          null,
        stock_quantity: stock,
        featured: form.featured,
        is_new_arrival: form.new_arrival,
        ...problemSolvingRpcFields(form),
        active: chosenStatus === "published",
        attributes: publicAttributes,
        search_terms: Array.from(
          new Set([...originalSearchTerms, ...form.name.toLowerCase().split(/\s+/).filter(Boolean)]),
        ),
      };
      const privateData = {
        short_description: form.short_description.trim(),
        supplier_name: form.supplier_name.trim(),
        supplier_product_url: form.supplier_url.trim(),
        supplier_price: supplierCost.supplierPrice,
        supplier_currency: supplierCost.supplierCurrency || "NGN",
        local_sourcing_cost_ngn: localCost,
        source_data: originalSourceData,
        source_image_urls: uploadedPhotos.flatMap((photo) => {
          const sourceUrl = photo.sourceUrl && photo.sourceUrl !== photo.url ? photo.sourceUrl : undefined;
          const cardImageUrl = photo.cardUrl && photo.cardUrl !== photo.url ? photo.cardUrl : undefined;
          const backgroundOptions = (photo.backgroundOptions || []).map((background) => {
            const imageUrl = background.uploadedUrl || background.url;
            const cardUrl = background.cardUploadedUrl || background.cardUrl;
            return { image_url: imageUrl, ...(cardUrl ? { card_image_url: cardUrl } : {}) };
          });
          const selectedBackgroundUrl = (photo.backgroundOptions || []).find(
            (background) => background.id === photo.selectedBackgroundId,
          );
          return sourceUrl || cardImageUrl || backgroundOptions.length
            ? [
                {
                  image_url: photo.uploadedUrl || photo.url,
                  ...(sourceUrl ? { source_url: sourceUrl } : {}),
                  ...(cardImageUrl ? { card_image_url: cardImageUrl } : {}),
                  ...(backgroundOptions.length ? { background_options: backgroundOptions } : {}),
                  ...(selectedBackgroundUrl
                    ? { selected_background_url: selectedBackgroundUrl.uploadedUrl || selectedBackgroundUrl.url }
                    : {}),
                },
              ]
            : [];
        }),
        status: chosenStatus,
        ...(videoRpcConfig ? { video: videoRpcConfig } : {}),
        ...(isNew ? { create_if_missing: true } : {}),
      };
      const imageRows = uploadedPhotos.flatMap((photo, index) => {
        const originalRow = {
          image_url: photo.uploadedUrl || photo.url,
          alt_text: photo.alt || form.name,
          sort_order: index * 2,
        };
        const cardUrl = photo.cardUploadedUrl || photo.cardUrl;
        return cardUrl && cardUrl !== photo.url
          ? [originalRow, { image_url: cardUrl, alt_text: photo.alt || form.name, sort_order: index * 2 + 1 }]
          : [originalRow];
      });
      const variants = variantList
        .filter((variant) => variant.label.trim())
        .map((variant) => {
          const variantPrice = variant.price.trim() ? Number(variant.price) : null;
          const variantStock = Number(variant.stock);
          if (variantPrice !== null && (!Number.isFinite(variantPrice) || variantPrice < 0))
            throw new Error(`Enter a valid NGN price for variant “${variant.label}”.`);
          if (!variant.stock.trim() || !Number.isInteger(variantStock) || variantStock < 0)
            throw new Error(
              `Confirm a non-negative whole stock quantity for variant “${variant.label}”; supplier availability is not treated as NEXTVO stock.`,
            );
          return {
            ...(variant.id ? { id: variant.id } : {}),
            label: variant.label.trim(),
            sku: variant.sku.trim() || null,
            price_ngn: variantPrice,
            stock_quantity: variantStock,
            options: parseOptions(variant.options),
          };
        });

      phase = "saving";
      const { data: savedId, error: saveError } = await db.rpc("nextvo_admin_save_product_with_preorder", {
        p_product: product,
        p_private: privateData,
        p_images: imageRows,
        p_variants: variants,
        p_preorder: preorderConfig,
      });
      phase = "save-response";
      if (saveError) {
        // A rejected database statement rolls back the whole combined RPC. Transport
        // and HTTP failures are different: their commit outcome remains uncertain.
        databaseErrorKnown = isProductSaveRollbackError(saveError);
        throw saveError;
      }
      if (!savedId) throw new Error("The database did not return a saved product ID.");
      saveCommitted = true;
      savedProductIdRef.current = savedId;
      let historyWarning = "";
      const importHistoryId =
        typeof originalSourceData.import_history_id === "string" ? originalSourceData.import_history_id : null;
      if (importHistoryId) {
        try {
          const { error: historyUpdateError } = await db
            .from("nextvo_import_history")
            .update({ status: "saved" })
            .eq("id", importHistoryId);
          if (historyUpdateError) historyWarning = " The product saved, but its import-history status did not update.";
        } catch {
          historyWarning = " The product saved, but its import-history status could not be checked.";
        }
      }
      uploadedPathsRef.current.clear();
      for (const photo of photosRef.current) {
        if (photo.url.startsWith("blob:")) URL.revokeObjectURL(photo.url);
        for (const background of photo.backgroundOptions || []) {
          if (background.url.startsWith("blob:")) URL.revokeObjectURL(background.url);
        }
      }
      const savedPhotos = uploadedPhotos.map((photo) => ({
        ...photo,
        url: photo.uploadedUrl || photo.url,
        cardUrl: photo.cardUploadedUrl || photo.cardUrl,
        file: undefined,
        uploadPath: undefined,
        uploadedUrl: undefined,
        cardUploadPath: undefined,
        cardUploadedUrl: undefined,
        backgroundOptions: (photo.backgroundOptions || []).map((background) => ({
          ...background,
          url: background.uploadedUrl || background.url,
          cardUrl: background.cardUploadedUrl || background.cardUrl,
          file: undefined,
          cardFile: undefined,
          uploadPath: undefined,
          uploadedUrl: undefined,
          cardUploadPath: undefined,
          cardUploadedUrl: undefined,
        })),
        uploadStatus: undefined,
        uploadError: undefined,
      }));
      photosRef.current = savedPhotos;
      setPhotos(savedPhotos);
      setCropPhotoId(null);
      setBackgroundEditorPhotoId(null);
      setRetryAction(null);
      setSaveOutcomeUncertain(false);
      setSuccess(
        (chosenStatus === "published"
          ? "Product saved and marked published in the shared catalogue."
          : chosenStatus === "draft"
            ? "Product saved as a draft in the shared catalogue."
            : `Product changes saved. Current status: ${chosenStatus}.`) + historyWarning,
      );
      setForm((current) => ({ ...current, status: chosenStatus }));
      setOriginalProductIdentity({ id: savedId, slug, active: chosenStatus === "published" });
      setOriginalSearchTerms(product.search_terms);
      if (videoDirty) {
        const previousPath = savedVideo?.storagePath;
        const nextPath = video?.storagePath;
        if (previousPath && previousPath !== nextPath) {
          // The product transaction has committed. Cleanup failure must not make a
          // committed save look rolled back; the private object is simply orphaned.
          void removeAdminProductVideo(previousPath).catch(() =>
            setSuccess((current) => `${current} An unused private video file could not be removed from Storage.`),
          );
        }
        const nextSavedVideo: ProductVideoDraft | null = video
          ? {
              ...video,
              file: undefined,
              uploadStatus: undefined,
              uploadError: undefined,
              url: video.sourceType === "upload" || video.url.startsWith("blob:") ? "" : video.url,
            }
          : null;
        if (video?.url.startsWith("blob:")) URL.revokeObjectURL(video.url);
        setVideo(nextSavedVideo);
        setSavedVideo(nextSavedVideo);
        setVideoDirty(false);
      }
      if (isNew) {
        router.replace(`/products/${savedId}`);
      } else {
        setReloadToken((token) => token + 1);
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (caught) {
      logProductSaveError(caught);
      const errorMessage = getProductSaveError(caught);
      if (saveCommitted) {
        // The product/pre-order transaction has committed. A later best-effort import
        // history update must not be reported as a failed product save.
        setSaveOutcomeUncertain(false);
        setError(
          `The product was saved, but a follow-up step needs attention: ${errorMessage} Your product ID and form are retained.`,
        );
      } else if (databaseErrorKnown) {
        // The combined RPC has no exception handler, so a rejected statement rolls
        // back both inner calls. Keep the ID, form and uploaded paths for a safe retry.
        setSaveOutcomeUncertain(false);
        setError(
          `Save failed; the database rolled back the product and pre-order changes. Your form and uploaded images are retained. ${errorMessage}`,
        );
      } else if (saveOutcomeUncertain || phase === "saving" || phase === "save-response") {
        // A lost response does not prove rollback. Do not remove images or claim a
        // duplicate was created; the retained ID makes the next attempt safe.
        setSaveOutcomeUncertain(true);
        setError(
          `The database outcome is unconfirmed. Your form and uploaded images were kept; check the product record before retrying. ${errorMessage}`,
        );
      } else {
        // Upload and validation failures also retain the selected files and paths.
        // Removing them here could destroy a successfully uploaded original.
        setError(`Save failed. Your product details and selected images are still in the form. ${errorMessage}`);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
      setUploadProgress({ complete: 0, total: 0, current: "" });
    }
  }

  const supplierSourceRecords = readSourceRecords(originalSourceData.sources);
  if (loading) return <div className="card loading-skeleton" style={{ height: 500 }} />;
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">CATALOGUE EDITOR</div>
          <h1>{isNew ? "Add product" : "Edit product"}</h1>
          <p>Changes are written to the shared NEXTVO Supabase catalogue.</p>
        </div>
        <Link href="/products" className="button ghost">
          <ArrowLeft size={15} />
          Back to products
        </Link>
      </div>
      {!SUPABASE_CONFIGURED && (
        <div className="notice warn" style={{ marginBottom: 15 }}>
          Add Supabase public connection variables before editing catalogue data.
        </div>
      )}
      {error && (
        <div className="notice error" role="alert" style={{ marginBottom: 15 }}>
          {error}
          {retryImageSelection && !processingImages && (
            <button
              className="button small ghost"
              type="button"
              style={{ marginLeft: 10 }}
              onClick={() => fileInputRef.current?.click()}
            >
              Select image again
            </button>
          )}
        </div>
      )}
      {success && (
        <div className="notice success" role="status" style={{ marginBottom: 15 }}>
          <Check size={17} />
          {success}
        </div>
      )}
      {handoffNotice && (
        <div className="notice warn" role="status" style={{ marginBottom: 15 }}>
          <PackagePlus size={16} />
          {handoffNotice}
        </div>
      )}
      {!privateFieldsReady && (
        <div className="notice warn" role="status" style={{ marginBottom: 15 }}>
          {privateSchemaError ||
            `Apply ${PRIVATE_METADATA_MIGRATION} and ${PRODUCT_SAVE_MIGRATION} to this Supabase project before product saves are enabled.`}
        </div>
      )}
      {processingImages && (
        <div className="helper" role="status" style={{ marginBottom: 15 }}>
          Reading selected image bytes, making stable copies and checking each image sequentially…
        </div>
      )}

      <form onSubmit={(event) => void save("draft", event)} className="stack">
        <div className="two-col">
          <div className="stack">
            <section className="card">
              <div className="section-title">
                <h2>Product details</h2>
                <span className="status-badge">Public catalogue</span>
              </div>
              <div className="form-grid">
                <div className="field full">
                  <label htmlFor="product-name">Product name *</label>
                  <input
                    id="product-name"
                    className="input"
                    required
                    value={form.name}
                    onChange={(event) => {
                      change("name", event.target.value);
                      if (isNew && (!form.slug || form.slug === slugifyProduct(form.name)))
                        change("slug", slugifyProduct(event.target.value));
                    }}
                    placeholder="Name customers will see"
                  />
                </div>
                <div className="field full">
                  <label htmlFor="product-slug">Product URL slug *</label>
                  <input
                    id="product-slug"
                    className="input"
                    value={form.slug}
                    onChange={(event) => change("slug", slugifyProduct(event.target.value))}
                    readOnly={!isNew && originalProductIdentity?.active === true}
                    placeholder="generated-from-product-name"
                  />
                  <span className="field-note">
                    Share link path: /products/{form.slug.trim() || slugifyProduct(form.name) || "product-name"}. Slugs
                    must be unique and at most 120 characters. Previously shared slugs are not redirected by this Admin
                    app.
                    {!isNew && originalProductIdentity?.active === true
                      ? " This published product's URL slug is locked to prevent a silent public URL change."
                      : ""}
                  </span>
                </div>
                <div className="field full">
                  <label htmlFor="short-description">Short description</label>
                  <input
                    id="short-description"
                    className="input"
                    value={form.short_description}
                    onChange={(event) => change("short_description", event.target.value)}
                    placeholder="One-line product summary"
                  />
                </div>
                <div className="field full">
                  <label htmlFor="product-description">Description</label>
                  <textarea
                    id="product-description"
                    className="textarea"
                    value={form.description}
                    onChange={(event) => change("description", event.target.value)}
                    placeholder="Accurate product details and relevant information"
                  />
                </div>
                <div className="field">
                  <label htmlFor="product-category">Department *</label>
                  <select
                    id="product-category"
                    className="select"
                    value={form.category_id}
                    onChange={(event) => changeCategory(event.target.value)}
                  >
                    <option value="">Choose department</option>
                    {categories
                      .filter((category) => category.active)
                      .map((category) => (
                        <option key={category.id} value={category.id}>
                          {category.name}
                        </option>
                      ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="product-subcategory">Subcategory</label>
                  <select
                    id="product-subcategory"
                    className="select"
                    value={form.subcategory_id}
                    onChange={(event) => changeSubcategory(event.target.value)}
                    disabled={!subcategories.length}
                  >
                    <option value="">No subcategory</option>
                    {subcategories.map((subcategory) => (
                      <option key={subcategory.id} value={subcategory.id}>
                        {subcategory.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="product-brand">Brand (optional)</label>
                  <input
                    id="product-brand"
                    className="input"
                    value={form.brand}
                    onChange={(event) => change("brand", event.target.value)}
                    placeholder="Brand"
                  />
                </div>
                <div className="field">
                  <label htmlFor="product-sku">SKU (internal / per variant)</label>
                  <input
                    id="product-sku"
                    className="input"
                    value={variantList[0]?.sku || ""}
                    onChange={(event) =>
                      setVariantList((variants) =>
                        variants.length
                          ? variants.map((variant, index) =>
                              index === 0 ? { ...variant, sku: event.target.value } : variant,
                            )
                          : [{ ...blankVariant, label: "Default", sku: event.target.value, stock: form.stock }],
                      )
                    }
                    placeholder="Optional SKU"
                  />
                  <span className="field-note">Stored on the default variant; not exposed with supplier cost.</span>
                </div>
                <div className="field">
                  <label htmlFor="selling-price">Selling price (NGN) *</label>
                  <input
                    id="selling-price"
                    className="input"
                    type="number"
                    min="0"
                    step="0.01"
                    required
                    value={form.price}
                    onChange={(event) => change("price", event.target.value)}
                    placeholder="0.00"
                  />
                  <span className="field-note">
                    This is the current price customers pay; it is saved to products.price_ngn.
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="compare-price">Different From price (original, NGN)</label>
                  <input
                    id="compare-price"
                    className="input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.compare}
                    onChange={(event) => change("compare", event.target.value)}
                    placeholder="Optional original price"
                  />
                  <span className="field-note">
                    Saved to products.compare_at_price_ngn; not the customer charge. Leave blank to show only Selling
                    price. It is crossed out only when higher than Selling price.
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="product-stock">Stock quantity *</label>
                  <input
                    id="product-stock"
                    className="input"
                    type="number"
                    min="0"
                    step="1"
                    value={form.stock}
                    onChange={(event) => change("stock", event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="product-status">Publishing status</label>
                  <select
                    id="product-status"
                    className="select"
                    value={form.status}
                    onChange={(event) => change("status", event.target.value)}
                  >
                    <option value="draft">Draft</option>
                    <option value="published">Published</option>
                    <option value="unpublished">Unpublished</option>
                    <option value="unavailable">Unavailable</option>
                  </select>
                  <span className="field-note">
                    Save changes preserves this selection. Save draft always sets Draft; Publish always sets Published.
                    Only Published sets products.active=true.
                  </span>
                </div>
              </div>
              <div className="actions" style={{ marginTop: 17 }}>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={form.featured}
                    onChange={(event) => change("featured", event.target.checked)}
                  />{" "}
                  Featured product
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={form.new_arrival}
                    onChange={(event) => change("new_arrival", event.target.checked)}
                  />{" "}
                  New arrival
                </label>
              </div>
            </section>

            <ProductClassificationPanel
              rows={problemSubcategories}
              value={{
                is_problem_solving: form.is_problem_solving,
                problem_solving_subcategory_id: form.problem_solving_subcategory_id,
              }}
              onChange={(next) => setForm((current) => ({ ...current, ...next }))}
              disabled={saving || processingImages}
            />

            <ProductVideoPanel
              productId={isNew ? null : id}
              video={video}
              savedVideo={savedVideo}
              dirty={videoDirty}
              disabled={saving || processingImages || saveOutcomeUncertain}
              uncertain={saveOutcomeUncertain}
              onChange={changeVideo}
              onPreviewChange={previewVideo}
              onApprovalChange={approvalVideo}
              onError={setError}
              onNotice={setSuccess}
            />

            <section className="card">
              <div className="section-title">
                <h2>Product photos</h2>
                <span className="tag">Use permitted images · 5 MB max per stored version</span>
              </div>
              <label className="select-photo">
                <ImagePlus size={25} />
                <b>Tap to add product photos</b>
                <span className="tag">
                  JPEG, PNG, WebP or AVIF · local visual estimate (not semantic AI) · exact 1600 × 1200 card rendition;
                  original gallery photo stays uncropped
                </span>
                <input
                  ref={fileInputRef}
                  key={fileInputKey}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/avif"
                  multiple
                  onChange={addFiles}
                  disabled={saving || processingImages}
                  style={{ display: "none" }}
                />
              </label>
              <div className="actions" style={{ marginTop: 10 }}>
                <input
                  className="input"
                  value={urlInput}
                  onChange={(event) => setUrlInput(event.target.value)}
                  placeholder="Add a public HTTPS image URL"
                  disabled={saving}
                />
                <button className="button" type="button" onClick={addUrl} disabled={saving}>
                  <Link2 size={14} />
                  Add URL
                </button>
              </div>
              {externalImageCount > 0 && (
                <div className="notice warn" style={{ marginTop: 10 }}>
                  <Link2 size={15} />
                  <span>
                    {externalImageCount} image{externalImageCount === 1 ? " is" : "s are"} still hosted outside NEXTVO
                    Storage and may disappear if the source URL changes. Copy permitted supplier images here, or confirm
                    this external source is permitted and that you understand the availability risk.
                  </span>
                </div>
              )}
              {externalImageCount > 0 && (
                <label className="checkbox" style={{ marginTop: 9 }}>
                  <input
                    type="checkbox"
                    checked={externalImagesConfirmed}
                    onChange={(event) => setExternalImagesConfirmed(event.target.checked)}
                  />{" "}
                  I have permission to reuse these images. If supplier-hosted images are copied, the source terms permit
                  copying them into NEXTVO Storage.
                </label>
              )}
              {pendingSupplierImages.length > 0 && (
                <button
                  className="button"
                  type="button"
                  style={{ marginTop: 10 }}
                  onClick={() => void copySupplierImagesToStorage()}
                  disabled={saving || copyingSupplierImages || !externalImagesConfirmed}
                >
                  <ImagePlus size={14} />
                  {copyingSupplierImages
                    ? "Copying supplier images…"
                    : `Copy ${pendingSupplierImages.length} supplier image${pendingSupplierImages.length === 1 ? "" : "s"} into Storage`}
                </button>
              )}
              {saveOutcomeUncertain && (
                <div className="notice warn" role="status" style={{ marginTop: 10 }}>
                  The previous save has no confirmed result. Uploaded images are being kept; check the product record
                  before retrying or removing a pending image.
                </div>
              )}
              <div className="photo-strip" style={{ marginTop: 13 }}>
                {photos.map((photo, index) => (
                  <div className="photo-tile" key={photo.id}>
                    <img src={photo.url} alt={photo.alt} />
                    <span
                      style={{
                        position: "absolute",
                        left: 4,
                        top: 4,
                        padding: "2px 4px",
                        background: "#080b12d9",
                        borderRadius: 5,
                        fontSize: 10,
                      }}
                    >
                      {index === 0 ? "MAIN" : index + 1}
                      {photo.file ? " · NEW" : ""}
                    </span>
                    {photo.file && (
                      <span
                        role="status"
                        style={{
                          position: "absolute",
                          left: 4,
                          right: 4,
                          top: 23,
                          padding: "3px 5px",
                          background:
                            photo.uploadStatus === "failed"
                              ? "#8d2d36e8"
                              : photo.uploadStatus === "uploaded"
                                ? "#17694de8"
                                : "#080b12d9",
                          borderRadius: 5,
                          color: "#fff",
                          fontSize: 10,
                          textAlign: "center",
                        }}
                      >
                        {photo.cropAnalysisState === "analysing"
                          ? "Reviewing locally…"
                          : photo.uploadStatus === "uploading"
                            ? "Preparing / uploading…"
                            : photo.uploadStatus === "uploaded"
                              ? "Uploaded · ready to save"
                              : photo.uploadStatus === "failed"
                                ? "Failed · retry available"
                                : photo.cropConfidence === "high"
                                  ? "Clear visual estimate · review"
                                  : "Crop review needed"}
                      </span>
                    )}
                    {photo.sourceUrl && (
                      <a
                        href={photo.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                        title={photo.sourceUrl}
                        aria-label={`Open original image source for photo ${index + 1}`}
                        style={{
                          position: "absolute",
                          left: 4,
                          bottom: 38,
                          padding: "3px 5px",
                          background: "#080b12d9",
                          borderRadius: 5,
                          color: "#d7e5ff",
                          fontSize: 10,
                        }}
                      >
                        SOURCE
                      </a>
                    )}
                    {photo.file && (
                      <button
                        type="button"
                        className="photo-crop-action"
                        onClick={() => setCropPhotoId((current) => (current === photo.id ? null : photo.id))}
                        aria-label={`Adjust 4:3 crop for ${photo.file.name}`}
                        aria-pressed={cropPhotoId === photo.id}
                        title="Adjust 4:3 crop"
                        disabled={saving}
                      >
                        <Crop size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="photo-background-action"
                      onClick={() => setBackgroundEditorPhotoId((current) => (current === photo.id ? null : photo.id))}
                      aria-label={`Choose backgrounds for image ${index + 1}`}
                      aria-pressed={backgroundEditorPhotoId === photo.id}
                      title={`Backgrounds · ${photo.backgroundOptions?.length || 0}/${MAX_PRODUCT_BACKGROUND_OPTIONS}`}
                      disabled={saving || processingImages}
                    >
                      <ImagePlus size={12} />
                    </button>
                    <div className="photo-actions">
                      <button
                        type="button"
                        onClick={() => movePhoto(index, -1)}
                        aria-label="Move photo up"
                        disabled={saving}
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => movePhoto(index, 1)}
                        aria-label="Move photo down"
                        disabled={saving}
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void removePhoto(index)}
                        aria-label="Remove photo"
                        disabled={
                          saving ||
                          (saveOutcomeUncertain &&
                            Boolean(
                              photo.uploadPath ||
                              photo.cardUploadPath ||
                              (photo.backgroundOptions || []).some(
                                (background) => background.uploadPath || background.cardUploadPath,
                              ),
                            ))
                        }
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {backgroundEditorPhoto && (
                <ProductBackgroundEditor
                  photoUrl={backgroundEditorPhoto.url}
                  photoAlt={`Image ${photos.findIndex((photo) => photo.id === backgroundEditorPhoto.id) + 1}`}
                  backgrounds={backgroundEditorPhoto.backgroundOptions || []}
                  selectedBackgroundId={backgroundEditorPhoto.selectedBackgroundId}
                  disabled={saving || processingImages || saveOutcomeUncertain}
                  onAdd={(file) => void addBackground(backgroundEditorPhoto.id, file)}
                  onSelect={(backgroundId) => selectBackground(backgroundEditorPhoto.id, backgroundId)}
                  onRemove={(backgroundId) => void removeBackground(backgroundEditorPhoto.id, backgroundId)}
                />
              )}
              {cropPhoto && (
                <div className="image-crop-editor">
                  <div className="image-crop-previews">
                    <div className="image-crop-preview-cell">
                      <h3>Original photo · visual estimate</h3>
                      <div className="image-source-preview">
                        <img
                          src={cropPhoto.url}
                          alt={`Original uploaded photograph: ${cropPhoto.file?.name || form.name}`}
                        />
                        {cropPhoto.subjectBounds && cropPhoto.imageWidth && cropPhoto.imageHeight && (
                          <svg
                            className="image-source-overlay"
                            viewBox={`0 0 ${cropPhoto.imageWidth} ${cropPhoto.imageHeight}`}
                            preserveAspectRatio="xMidYMid meet"
                            aria-hidden="true"
                          >
                            <rect
                              x={cropPhoto.subjectBounds.x * cropPhoto.imageWidth}
                              y={cropPhoto.subjectBounds.y * cropPhoto.imageHeight}
                              width={cropPhoto.subjectBounds.width * cropPhoto.imageWidth}
                              height={cropPhoto.subjectBounds.height * cropPhoto.imageHeight}
                              fill="rgba(80, 144, 255, 0.12)"
                              stroke="#76a9ff"
                              strokeWidth={Math.max(2, cropPhoto.imageWidth / 280)}
                            />
                            {cropPreviewRegion?.mode === "crop" && (
                              <rect
                                x={cropPreviewRegion.x}
                                y={cropPreviewRegion.y}
                                width={cropPreviewRegion.width}
                                height={cropPreviewRegion.height}
                                fill="none"
                                stroke="#ffd16b"
                                strokeDasharray={`${cropPhoto.imageWidth / 35} ${cropPhoto.imageWidth / 55}`}
                                strokeWidth={Math.max(2, cropPhoto.imageWidth / 400)}
                              />
                            )}
                          </svg>
                        )}
                      </div>
                    </div>
                    <div className="image-crop-preview-cell">
                      <h3>Final 4:3 card preview</h3>
                      <div className={`image-crop-preview${cropPhoto.cropMode === "contain" ? " is-contained" : ""}`}>
                        {cropPhoto.cropMode === "contain" && cropPhoto.imageHasTransparency === false && (
                          <img
                            className="image-crop-blurred-background"
                            src={cropPhoto.url}
                            alt=""
                            aria-hidden="true"
                          />
                        )}
                        <img
                          className={
                            cropPreviewRegion?.mode === "crop" ? "image-crop-source-crop" : "image-crop-source-contain"
                          }
                          src={cropPhoto.url}
                          alt={`4:3 card crop preview for ${cropPhoto.file?.name || form.name}`}
                          style={cropPreviewStyle || { width: "100%", height: "100%", objectFit: "contain" }}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="image-crop-fields">
                    <p className="helper">
                      <strong>Important:</strong> this local contrast/saliency estimate is not semantic AI and does not
                      identify product categories. It never uploads the photo for analysis.{" "}
                      {cropPhoto.cropReason || "Checking the image locally…"}
                    </p>
                    {cropPhoto.cropConfidence && (
                      <p className={`crop-confidence confidence-${cropPhoto.cropConfidence}`} role="status">
                        <strong>
                          {cropPhoto.cropAnalysisState === "analysing"
                            ? "Reviewing"
                            : cropPhoto.cropConfidence === "high"
                              ? "Clear visual estimate"
                              : cropPhoto.cropConfidence === "medium"
                                ? "Possible subject area"
                                : "Manual review needed"}
                        </strong>
                        {cropPhoto.cropReason ? ` · ${cropPhoto.cropReason}` : ""}
                      </p>
                    )}
                    {cropPhoto.cropMode === "contain" && cropPhoto.imageHasTransparency === false && (
                      <p className="helper">
                        To keep the whole photo visible, the frame softly extends the same photograph behind it; the
                        centered original photo remains intact. Transparent PNG/WebP/AVIF artwork keeps its
                        transparency.
                      </p>
                    )}
                    <div className="crop-control-row">
                      <button
                        type="button"
                        className="button small ghost"
                        onClick={() =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id ? { ...photo, cropConfirmed: true } : photo,
                            ),
                          )
                        }
                        disabled={
                          saving || cropPhoto.cropAnalysisState !== "ready" || cropPhoto.cropConfidence === "low"
                        }
                      >
                        Accept suggested crop
                      </button>
                      <button
                        type="button"
                        className="button small ghost"
                        onClick={() => {
                          if (!cropPhoto.imageWidth || !cropPhoto.imageHeight) return;
                          const suggestion = suggestProductCrop(
                            cropPhoto.subjectBounds ?? null,
                            cropPhoto.cropConfidence ?? "low",
                            cropPhoto.imageWidth,
                            cropPhoto.imageHeight,
                          );
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? {
                                    ...photo,
                                    cropX: suggestion.x,
                                    cropY: suggestion.y,
                                    cropZoom: suggestion.zoom,
                                    cropMode: suggestion.mode,
                                    cropConfirmed: photo.cropConfidence === "high",
                                  }
                                : photo,
                            ),
                          );
                        }}
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready"}
                      >
                        Reset to automatic crop
                      </button>
                      <button
                        type="button"
                        className="button small ghost"
                        onClick={() =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? {
                                    ...photo,
                                    cropX: 0.5,
                                    cropY: 0.5,
                                    cropZoom: 1,
                                    cropMode: "contain",
                                    cropConfirmed: true,
                                  }
                                : photo,
                            ),
                          )
                        }
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready"}
                      >
                        Use safe full-photo fit
                      </button>
                    </div>
                    <label className="field">
                      <span>Horizontal framing · move crop area</span>
                      <input
                        className="crop-position"
                        type="range"
                        min="0"
                        max="100"
                        value={Math.round((cropPhoto.cropX ?? 0.5) * 100)}
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready" || cropPhoto.cropMode === "contain"}
                        onChange={(event) =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? { ...photo, cropX: Number(event.target.value) / 100, cropConfirmed: false }
                                : photo,
                            ),
                          )
                        }
                      />
                    </label>
                    <label className="field">
                      <span>Vertical framing · move crop area</span>
                      <input
                        className="crop-position"
                        type="range"
                        min="0"
                        max="100"
                        value={Math.round((cropPhoto.cropY ?? 0.5) * 100)}
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready" || cropPhoto.cropMode === "contain"}
                        onChange={(event) =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? { ...photo, cropY: Number(event.target.value) / 100, cropConfirmed: false }
                                : photo,
                            ),
                          )
                        }
                      />
                    </label>
                    <label className="field">
                      <span>Zoom · {Math.round((cropPhoto.cropZoom ?? 1) * 100)}%</span>
                      <input
                        className="crop-position"
                        type="range"
                        min="100"
                        max="400"
                        step="5"
                        value={Math.round((cropPhoto.cropZoom ?? 1) * 100)}
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready"}
                        onChange={(event) =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? {
                                    ...photo,
                                    cropZoom: Number(event.target.value) / 100,
                                    cropMode: "crop",
                                    cropConfirmed: false,
                                  }
                                : photo,
                            ),
                          )
                        }
                      />
                    </label>
                    <div className="crop-control-row">
                      <button
                        type="button"
                        className="button small ghost"
                        onClick={() =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? {
                                    ...photo,
                                    cropZoom: Math.max(1, (photo.cropZoom ?? 1) - 0.2),
                                    cropMode: "crop",
                                    cropConfirmed: false,
                                  }
                                : photo,
                            ),
                          )
                        }
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready" || (cropPhoto.cropZoom ?? 1) <= 1}
                      >
                        Zoom out
                      </button>
                      <button
                        type="button"
                        className="button small ghost"
                        onClick={() =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id
                                ? {
                                    ...photo,
                                    cropZoom: Math.min(4, (photo.cropZoom ?? 1) + 0.2),
                                    cropMode: "crop",
                                    cropConfirmed: false,
                                  }
                                : photo,
                            ),
                          )
                        }
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready" || (cropPhoto.cropZoom ?? 1) >= 4}
                      >
                        Zoom in
                      </button>
                      <button
                        type="button"
                        className="button small"
                        onClick={() =>
                          setPhotos((current) =>
                            current.map((photo) =>
                              photo.id === cropPhoto.id ? { ...photo, cropConfirmed: true } : photo,
                            ),
                          )
                        }
                        disabled={saving || cropPhoto.cropAnalysisState !== "ready"}
                      >
                        Confirm final crop
                      </button>
                      <button type="button" className="button small ghost" onClick={() => setCropPhotoId(null)}>
                        Done
                      </button>
                    </div>
                    {!cropPhoto.cropConfirmed && cropPhoto.cropAnalysisState === "ready" && (
                      <p className="crop-confirmation-note">
                        This image needs confirmation before the product can be saved.
                      </p>
                    )}
                  </div>
                </div>
              )}
              {photos
                .filter((photo) => photo.uploadError)
                .map((photo) => (
                  <p
                    key={`${photo.id}-error`}
                    role="alert"
                    className="field-note"
                    style={{ color: "#ffb1b1", marginTop: 8 }}
                  >
                    {photo.file?.name}: {photo.uploadError}
                  </p>
                ))}
              {uploadProgress.total > 0 && (
                <div role="status" className="helper" style={{ marginTop: 10 }}>
                  <LoaderCircle size={13} style={{ verticalAlign: "middle", marginRight: 5 }} />
                  Preparing or uploading product image/background {uploadProgress.complete + 1} of{" "}
                  {uploadProgress.total}
                  {uploadProgress.current ? `: ${uploadProgress.current}` : ""}…
                </div>
              )}
              {!saving && retryAction && (
                <button
                  className="button ghost"
                  type="button"
                  style={{ marginTop: 10 }}
                  onClick={() => void save(retryAction)}
                >
                  <Save size={14} />
                  Retry save with retained images
                </button>
              )}
              {!saving && retryAction && photos.some((photo) => photo.uploadStatus === "failed") && (
                <button
                  className="button ghost"
                  type="button"
                  style={{ marginTop: 10 }}
                  onClick={() => void save(retryAction)}
                >
                  <ImagePlus size={14} />
                  Retry failed image stages
                </button>
              )}
            </section>

            <section className="card">
              <div className="section-title">
                <h2>Variants</h2>
                <button
                  type="button"
                  className="button small"
                  onClick={() => setVariantList((variants) => [...variants, { ...blankVariant }])}
                >
                  <Plus size={13} />
                  Add variant
                </button>
              </div>
              <p className="helper">
                Variant options and stock are stored in the existing shared product_variants table.
              </p>
              {variantList.map((variant, index) => (
                <div
                  key={variant.id || index}
                  className="form-grid"
                  style={{ padding: "14px 0", borderTop: "1px solid #263144" }}
                >
                  <div className="field">
                    <label>Label</label>
                    <input
                      className="input"
                      value={variant.label}
                      onChange={(event) =>
                        setVariantList((items) =>
                          items.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, label: event.target.value } : item,
                          ),
                        )
                      }
                      placeholder="e.g. Blue / Medium"
                    />
                  </div>
                  <div className="field">
                    <label>Variant SKU</label>
                    <input
                      className="input"
                      value={variant.sku}
                      onChange={(event) =>
                        setVariantList((items) =>
                          items.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, sku: event.target.value } : item,
                          ),
                        )
                      }
                    />
                  </div>
                  <div className="field">
                    <label>Variant price override (NGN)</label>
                    <input
                      className="input"
                      type="number"
                      min="0"
                      step="0.01"
                      value={variant.price}
                      onChange={(event) =>
                        setVariantList((items) =>
                          items.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, price: event.target.value } : item,
                          ),
                        )
                      }
                      placeholder="Use main price"
                    />
                  </div>
                  <div className="field">
                    <label>Variant stock</label>
                    <input
                      className="input"
                      type="number"
                      min="0"
                      step="1"
                      value={variant.stock}
                      onChange={(event) =>
                        setVariantList((items) =>
                          items.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, stock: event.target.value } : item,
                          ),
                        )
                      }
                    />
                  </div>
                  <div className="field full">
                    <label>Options (key=value, comma-separated)</label>
                    <input
                      className="input"
                      value={variant.options}
                      onChange={(event) =>
                        setVariantList((items) =>
                          items.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, options: event.target.value } : item,
                          ),
                        )
                      }
                      placeholder="colour=Blue, size=Medium"
                    />
                  </div>
                  <div className="field full">
                    <button
                      type="button"
                      className="button danger small"
                      onClick={() =>
                        setVariantList((variants) => variants.filter((_, itemIndex) => itemIndex !== index))
                      }
                    >
                      <Trash2 size={13} />
                      Remove option
                    </button>
                  </div>
                </div>
              ))}
            </section>

            {variationHints.length > 0 && (
              <section className="card">
                <div className="section-title">
                  <h2>Imported variation hints</h2>
                  <span className="status-badge amber">Review only</span>
                </div>
                <p className="helper">
                  These labels came from source metadata and are not verified NEXTVO variants. Add a group only if it
                  matches the actual product; each variant will still require a manually confirmed stock quantity.
                </p>
                {variationHints.map((hint, index) => (
                  <div key={`${hint.name}-${index}`} className="stat-line">
                    <span>
                      <b>{hint.name}</b>
                      <br />
                      <small>{hint.values.join(" · ")}</small>
                    </span>
                    <button
                      type="button"
                      className="button small ghost"
                      onClick={() => addVariationHintAsVariants(hint)}
                    >
                      <Plus size={13} />
                      Add as variant options
                    </button>
                  </div>
                ))}
              </section>
            )}

            <section className="card">
              <div className="section-title">
                <h2>Key features</h2>
                <span className="status-badge">Public catalogue</span>
              </div>
              <div className="actions">
                <input
                  className="input"
                  value={featureInput}
                  onChange={(event) => setFeatureInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addFeature();
                    }
                  }}
                  placeholder="Add a factual, customer-visible feature"
                />
                <button type="button" className="button" onClick={addFeature} disabled={!featureInput.trim()}>
                  <Plus size={14} />
                  Add feature
                </button>
              </div>
              {keyFeatures.length ? (
                <div className="actions" style={{ marginTop: 12 }}>
                  {keyFeatures.map((feature, index) => (
                    <span
                      key={`${feature}-${index}`}
                      className="tag"
                      style={{ display: "inline-flex", gap: 6, alignItems: "center" }}
                    >
                      {feature}
                      <button
                        type="button"
                        aria-label={`Remove feature ${feature}`}
                        onClick={() =>
                          setKeyFeatures((current) => current.filter((_, featureIndex) => featureIndex !== index))
                        }
                        style={{ background: "none", border: 0, color: "inherit", cursor: "pointer" }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="field-note">
                  No features added. Only enter details supported by the product information.
                </p>
              )}
            </section>

            <section className="card">
              <div className="section-title">
                <h2>Practical guides</h2>
                <span className="tag">Public · one item per line</span>
              </div>
              <p className="field-note" style={{ marginBottom: 10 }}>
                Saved into the product&apos;s attributes and shown on the product page. Existing attribute values are
                preserved; only these two lists are replaced.
              </p>
              <div className="ai-draft-panel">
                <div className="ai-draft-heading">
                  <Sparkles size={16} />
                  <div>
                    <b>Fill what&apos;s in the box and how to use it</b>
                    <p className="field-note" style={{ margin: "2px 0 0" }}>
                      Paste any product description. AI writes the two lists below, plus the specifications for the
                      chosen category. You review everything before saving.
                    </p>
                  </div>
                </div>

                <div className="field" style={{ marginBottom: 10 }}>
                  <label htmlFor="ai-paste">Product description</label>
                  <textarea
                    id="ai-paste"
                    className="input"
                    rows={5}
                    placeholder="Paste the description here — from a supplier page, a WhatsApp message, or your own notes."
                    value={aiPaste}
                    onChange={(event) => setAiPaste(event.target.value)}
                  />
                  <p className="field-note">
                    Leave this empty to use the description already on this product.
                    {specificationFields.length
                      ? ` ${specificationFields.length} specification field${specificationFields.length === 1 ? "" : "s"} will also be filled where the text supports them.`
                      : " Pick a category too if you want specifications filled."}
                  </p>
                </div>

                {aiDrafting ? (
                  <div className="notice" role="status">
                    <LoaderCircle size={15} className="spin" />
                    <span>Reading the description and writing the guides…</span>
                  </div>
                ) : (
                  <div className="ai-draft-row">
                    <button
                      className="button primary"
                      type="button"
                      onClick={() => void draftWithAi("paste")}
                      disabled={saving}
                      title="Reads the description and writes what's in the box, how to use, and the specifications it can support."
                    >
                      <Sparkles size={15} />
                      {aiPaste.trim() || form.description.trim() ? "Write the guides" : "Repair this product"}
                    </button>
                    {hasSupplierText && (
                      <button
                        className="button ghost"
                        type="button"
                        onClick={() => void draftWithAi("supplier")}
                        disabled={saving}
                        title="Use the imported supplier listing instead of pasted text."
                      >
                        Use the imported listing
                      </button>
                    )}
                  </div>
                )}
              </div>
              {aiResult && (
                <div className="notice" role="status" style={{ marginBottom: 12 }}>
                  <Sparkles size={15} />
                  <div style={{ flex: 1 }}>
                    <div>{aiResult.message}</div>
                    {aiResult.assumed.length > 0 && (
                      <div className="field-note" style={{ marginTop: 6 }}>
                        <b>I assumed:</b> {aiResult.assumed.join(" · ")}. Check these are true before saving.
                      </div>
                    )}
                  </div>
                  <button
                    className="button small ghost"
                    type="button"
                    style={{ marginLeft: "auto" }}
                    onClick={() => setAiResult(null)}
                  >
                    Dismiss
                  </button>
                </div>
              )}
              {(["whats_in_the_box", "how_to_use"] as GuideKey[]).map((key) => (
                <div className="field" key={key}>
                  <label htmlFor={`guide-${key}`}>{GUIDE_LABELS[key]}</label>
                  <textarea
                    id={`guide-${key}`}
                    className="input"
                    rows={key === "whats_in_the_box" ? 4 : 5}
                    placeholder={GUIDE_PLACEHOLDERS[key]}
                    value={guideText[key]}
                    onChange={(event) => setGuideText((current) => ({ ...current, [key]: event.target.value }))}
                  />
                  <p className="field-note">
                    {parseGuideList(guideText[key]).length} line
                    {parseGuideList(guideText[key]).length === 1 ? "" : "s"}
                    {key === "how_to_use" ? " · simple English steps" : " · each line becomes one bullet"}
                  </p>
                </div>
              ))}
            </section>

            <section className="card">
              <div className="section-title">
                <h2>Structured specifications</h2>
                <span className="tag">Category-aware · public</span>
              </div>
              {specificationFields.length ? (
                <div className="form-grid">
                  {specificationFields.map((field) => {
                    const value = specificationValues[field.key] || "";
                    const selectedValues = value
                      .split(",")
                      .map((entry) => entry.trim())
                      .filter(Boolean);
                    const unit = specificationUnits[field.key] || field.unit || "";
                    if (field.type === "multi_select")
                      return (
                        <div className="field full" key={field.key}>
                          <label>{field.label}</label>
                          {field.options?.length ? (
                            <div className="actions">
                              {field.options.map((option) => (
                                <label className="checkbox" key={option}>
                                  <input
                                    type="checkbox"
                                    checked={selectedValues.includes(option)}
                                    onChange={(event) => {
                                      const selected = new Set(selectedValues);
                                      if (event.target.checked) selected.add(option);
                                      else selected.delete(option);
                                      setSpecificationValues((current) => ({
                                        ...current,
                                        [field.key]: Array.from(selected).join(", "),
                                      }));
                                    }}
                                  />
                                  {option}
                                </label>
                              ))}
                            </div>
                          ) : null}
                          {field.allowCustom || !field.options?.length ? (
                            <input
                              className="input"
                              aria-label={`${field.label} values`}
                              value={
                                field.options?.length
                                  ? selectedValues.filter((entry) => !field.options?.includes(entry)).join(", ")
                                  : value
                              }
                              onChange={(event) => {
                                if (!field.options?.length) {
                                  setSpecificationValues((current) => ({
                                    ...current,
                                    [field.key]: event.target.value,
                                  }));
                                  return;
                                }
                                const predefined = selectedValues.filter((entry) => field.options?.includes(entry));
                                const custom = event.target.value
                                  .split(",")
                                  .map((entry) => entry.trim())
                                  .filter(Boolean);
                                setSpecificationValues((current) => ({
                                  ...current,
                                  [field.key]: [...predefined, ...custom].join(", "),
                                }));
                              }}
                              placeholder={
                                field.options?.length
                                  ? "Other values, separated by commas"
                                  : "Values separated by commas"
                              }
                            />
                          ) : null}
                        </div>
                      );
                    if (field.type === "boolean")
                      return (
                        <div className="field" key={field.key}>
                          <label>{field.label}</label>
                          <select
                            className="select"
                            value={value}
                            onChange={(event) =>
                              setSpecificationValues((current) => ({ ...current, [field.key]: event.target.value }))
                            }
                          >
                            <option value="">Not specified</option>
                            <option value="true">Yes</option>
                            <option value="false">No</option>
                          </select>
                        </div>
                      );
                    if (field.type === "measurement")
                      return (
                        <div className="field" key={field.key}>
                          <label>{field.label}</label>
                          <div className="actions">
                            <input
                              className="input"
                              type="number"
                              step="any"
                              value={value}
                              onChange={(event) =>
                                setSpecificationValues((current) => ({ ...current, [field.key]: event.target.value }))
                              }
                              placeholder="Measurement"
                            />
                            {field.units?.length ? (
                              <select
                                className="select"
                                aria-label={`${field.label} unit`}
                                value={unit}
                                onChange={(event) =>
                                  setSpecificationUnits((current) => ({ ...current, [field.key]: event.target.value }))
                                }
                              >
                                <option value="">Unit</option>
                                {unit && !field.units.includes(unit) && <option value={unit}>{unit} (existing)</option>}
                                {field.units.map((candidate) => (
                                  <option value={candidate} key={candidate}>
                                    {candidate}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                className="input"
                                aria-label={`${field.label} unit`}
                                value={unit}
                                onChange={(event) =>
                                  setSpecificationUnits((current) => ({ ...current, [field.key]: event.target.value }))
                                }
                                placeholder="Unit"
                              />
                            )}
                          </div>
                        </div>
                      );
                    if (field.type === "select" || field.type === "custom_select")
                      return (
                        <div className="field" key={field.key}>
                          <label>{field.label}</label>
                          <select
                            className="select"
                            value={value}
                            onChange={(event) =>
                              setSpecificationValues((current) => ({ ...current, [field.key]: event.target.value }))
                            }
                          >
                            <option value="">Choose or leave unspecified</option>
                            {value && !field.options?.includes(value) && (
                              <option value={value}>{value} (existing/custom)</option>
                            )}
                            {field.options?.map((option) => (
                              <option value={option} key={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                          {field.allowCustom && (
                            <input
                              className="input"
                              value={value && !field.options?.includes(value) ? value : ""}
                              onChange={(event) =>
                                setSpecificationValues((current) => ({ ...current, [field.key]: event.target.value }))
                              }
                              placeholder="Or enter a custom value"
                              style={{ marginTop: 7 }}
                            />
                          )}
                        </div>
                      );
                    return (
                      <div className="field" key={field.key}>
                        <label>{field.label}</label>
                        <input
                          className="input"
                          type={field.type === "number" ? "number" : "text"}
                          step={field.type === "number" ? "any" : undefined}
                          value={value}
                          onChange={(event) =>
                            setSpecificationValues((current) => ({ ...current, [field.key]: event.target.value }))
                          }
                          placeholder={field.unit ? `Value (${field.unit})` : "Optional"}
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="notice warn">
                  Choose a department and subcategory to show the matching specification fields. Existing specifications
                  are kept below as editable custom rows.
                </div>
              )}
              <div className="section-title" style={{ marginTop: 18 }}>
                <h3>Custom specifications</h3>
                <button
                  type="button"
                  className="button small"
                  onClick={() =>
                    setCustomSpecifications((current) => [
                      ...current,
                      { id: crypto.randomUUID(), label: "", value: "" },
                    ])
                  }
                >
                  <Plus size={13} />
                  Add custom field
                </button>
              </div>
              {customSpecifications.map((row) => (
                <div key={row.id} className="form-grid" style={{ marginTop: 9 }}>
                  <div className="field">
                    <label>Specification name</label>
                    <input
                      className="input"
                      value={row.label}
                      onChange={(event) =>
                        setCustomSpecifications((current) =>
                          current.map((item) => (item.id === row.id ? { ...item, label: event.target.value } : item)),
                        )
                      }
                      placeholder="e.g. Care instructions"
                    />
                  </div>
                  <div className="field">
                    <label>Value</label>
                    <input
                      className="input"
                      value={row.value}
                      onChange={(event) =>
                        setCustomSpecifications((current) =>
                          current.map((item) => (item.id === row.id ? { ...item, value: event.target.value } : item)),
                        )
                      }
                      placeholder="Accurate product detail"
                    />
                  </div>
                  <div className="field full">
                    <button
                      type="button"
                      className="button danger small"
                      onClick={() => setCustomSpecifications((current) => current.filter((item) => item.id !== row.id))}
                    >
                      <Trash2 size={13} />
                      Remove specification
                    </button>
                  </div>
                </div>
              ))}
            </section>
          </div>

          <aside className="stack">
            <section className="card">
              <div className="section-title">
                <h2>Supplier & internal cost</h2>
                <span className="status-badge amber">Admin-only</span>
              </div>
              <p className="helper">
                Supplier reference data and local sourcing cost are stored in the separate private Admin details table.
                They are not exposed in the public product row.
              </p>
              <div className="stack">
                <div className="field">
                  <label>Supplier name</label>
                  <input
                    className="input"
                    value={form.supplier_name}
                    onChange={(event) => change("supplier_name", event.target.value)}
                    placeholder="Supplier"
                  />
                </div>
                <div className="field">
                  <label>Supplier product URL</label>
                  <input
                    className="input"
                    type="url"
                    value={form.supplier_url}
                    onChange={(event) => change("supplier_url", event.target.value)}
                    placeholder="https://…"
                  />
                </div>
                <div className="form-grid">
                  <div className="field">
                    <label>Supplier reference price</label>
                    <input
                      className="input"
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.supplier_price}
                      onChange={(event) => change("supplier_price", event.target.value)}
                      placeholder="Not found"
                    />
                  </div>
                  <div className="field">
                    <label>Reference currency</label>
                    <input
                      className="input"
                      value={form.supplier_currency}
                      onChange={(event) => change("supplier_currency", event.target.value.toUpperCase())}
                      maxLength={3}
                      placeholder="USD / GBP / EUR / NGN"
                    />
                  </div>
                </div>
                <div className="field">
                  <label>Local sourcing cost (NGN)</label>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.local_sourcing_cost}
                    onChange={(event) => change("local_sourcing_cost", event.target.value)}
                    placeholder="Optional; enter a confirmed cost"
                  />
                  <span className="field-note">
                    Separate from the supplier reference price, NEXTVO selling price and compare-at price.
                  </span>
                </div>
                {supplierSourceRecords.length > 0 && (
                  <div className="stack">
                    <div className="section-title">
                      <h3>Captured source records</h3>
                      <span className="tag">Private</span>
                    </div>
                    {supplierSourceRecords.map((source, index) => {
                      const sourceUrl = safeSupplierSourceUrl(source.url);
                      const title =
                        typeof source.title === "string" && source.title.trim()
                          ? source.title
                          : typeof source.supplier_host === "string"
                            ? source.supplier_host
                            : `Source ${index + 1}`;
                      const price =
                        typeof source.price === "string" && source.price
                          ? `${typeof source.currency === "string" ? source.currency : "Currency not identified"} ${source.price}`
                          : "Price not captured";
                      return (
                        <div key={`${index}-${sourceUrl || title}`} className="stat-line">
                          <span>
                            <b>{title}</b>
                            <br />
                            <small>
                              {price}
                              {typeof source.seller === "string" && source.seller ? ` · ${source.seller}` : ""}
                            </small>
                          </span>
                          {sourceUrl && (
                            <a
                              href={sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`Open supplier source ${index + 1}`}
                            >
                              <ExternalLink size={14} />
                            </a>
                          )}
                        </div>
                      );
                    })}
                    <details>
                      <summary className="field-note" style={{ cursor: "pointer" }}>
                        Review original captured source JSON
                      </summary>
                      <pre
                        style={{
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                          maxHeight: 360,
                          overflow: "auto",
                          fontSize: 11,
                        }}
                      >
                        {JSON.stringify(originalSourceData, null, 2)}
                      </pre>
                    </details>
                  </div>
                )}
              </div>
            </section>
            <section className="card">
              <div className="section-title">
                <h2>Pre-order</h2>
                <span className={preorder.isPreorder ? "status-badge green" : "status-badge"}>
                  {preorder.isPreorder ? "Pre-order product" : "In stock"}
                </span>
              </div>
              <p className="helper">
                Fulfilment mode controls how future orders are treated: <b>In stock</b> or <b>Pre-order (overseas)</b>.
                The separate accepting switch controls whether new pre-orders are open. Switching to In stock turns
                accepting off but preserves the saved delivery window, message and private costs for a later deliberate
                re-enable. Existing orders keep their purchase-time snapshot.
              </p>
              <div className="stack">
                <label className="field" style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={preorder.isPreorder}
                    onChange={(event) => togglePreorder(event.target.checked)}
                    style={{ width: 18, height: 18 }}
                  />
                  <span style={{ fontWeight: 600 }}>Use pre-order fulfilment (overseas)</span>
                </label>
                <span className="field-note">
                  Current mode: {preorder.isPreorder ? "Pre-order" : "In stock"}. The accepting-preorders switch below
                  is independent; it never changes the mode by itself.
                </span>

                {preorder.isPreorder && (
                  <div className="stack">
                    <label
                      className="field"
                      style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}
                    >
                      <input
                        type="checkbox"
                        checked={preorder.accepting}
                        onChange={(event) =>
                          setPreorder((current) => ({ ...current, accepting: event.target.checked }))
                        }
                        style={{ width: 18, height: 18 }}
                      />
                      <span>Currently accepting pre-orders</span>
                    </label>
                    {!preorder.accepting && (
                      <span className="field-note">
                        Paused: the product stays configured as a pre-order but will not take new pre-orders.
                      </span>
                    )}

                    <div className="form-grid">
                      <div className="field">
                        <label>Pre-Order Delivery Minimum Days</label>
                        <input
                          className="input"
                          type="number"
                          min="1"
                          step="1"
                          value={preorder.minDays}
                          onChange={(event) => setPreorder((current) => ({ ...current, minDays: event.target.value }))}
                          placeholder="14"
                        />
                      </div>
                      <div className="field">
                        <label>Pre-Order Delivery Maximum Days</label>
                        <input
                          className="input"
                          type="number"
                          min="1"
                          step="1"
                          value={preorder.maxDays}
                          onChange={(event) => setPreorder((current) => ({ ...current, maxDays: event.target.value }))}
                          placeholder="25"
                        />
                      </div>
                    </div>
                    {preorderWindowError && (
                      <span className="field-note" style={{ color: "var(--danger, #b42318)" }} role="alert">
                        {preorderWindowError}
                      </span>
                    )}

                    <div className="field">
                      <label>Pre-Order Message</label>
                      <textarea
                        className="input"
                        rows={3}
                        maxLength={1000}
                        value={preorder.message}
                        onChange={(event) => setPreorder((current) => ({ ...current, message: event.target.value }))}
                        placeholder="This product ships from overseas. Please allow 14-25 days for delivery."
                      />
                      <span className="field-note">
                        Shown to the customer on the product page and at checkout. {preorder.message.length}/1000
                        characters.
                      </span>
                    </div>

                    <div className="notice" aria-live="polite" style={{ display: "grid", gap: 5 }}>
                      <b>Customer-facing notice preview</b>
                      <span>{preorderNotice}</span>
                      <small className="field-note">
                        Preview only. The Storefront must render the saved public message and window; it must not
                        receive supplier costs or estimated profit.
                      </small>
                    </div>

                    <div className="form-grid">
                      <div className="field">
                        <label>Private · Supplier Product Cost (NGN)</label>
                        <input
                          className="input"
                          type="number"
                          min="0"
                          step="0.01"
                          value={preorder.supplierCost}
                          onChange={(event) =>
                            setPreorder((current) => ({ ...current, supplierCost: event.target.value }))
                          }
                          placeholder="8500"
                        />
                      </div>
                      <div className="field">
                        <label>Private · Supplier Shipping Cost (NGN)</label>
                        <input
                          className="input"
                          type="number"
                          min="0"
                          step="0.01"
                          value={preorder.shippingCost}
                          onChange={(event) =>
                            setPreorder((current) => ({ ...current, shippingCost: event.target.value }))
                          }
                          placeholder="3238"
                        />
                      </div>
                    </div>
                    <span className="field-note">
                      Private Admin only: these costs are stored only in the protected private-details structure and are
                      never sent in public product JSON or Storefront responses. Overseas supplier shipping is separate
                      from any local delivery fee included in the displayed selling price.
                    </span>

                    <div className="field">
                      <label>Total Supplier Cost (NGN)</label>
                      <input
                        className="input"
                        value={preorderTotalCost === null ? "" : preorderTotalCost.toFixed(2)}
                        readOnly
                        placeholder="Product cost + shipping"
                        style={{ background: "var(--muted, #f5f5f5)" }}
                      />
                      <span className="field-note">
                        Calculated as Supplier Product Cost + Supplier Shipping Cost. It updates as you type.
                      </span>
                    </div>

                    <div className="field">
                      <label>Estimated Gross Profit (NGN)</label>
                      <input
                        className="input"
                        value={preorderProfit === null ? "" : preorderProfit.toFixed(2)}
                        readOnly
                        placeholder="Selling price − total supplier cost"
                        style={{ background: "var(--muted, #f5f5f5)" }}
                      />
                      <span className="field-note">
                        {preorderSellingPrice === null
                          ? "Enter a selling price above to see the estimate."
                          : !Number.isFinite(preorderSellingPrice) || preorderSellingPrice < 0
                            ? "Enter a valid non-negative selling price to see the estimate."
                            : preorderTotalCost === null
                              ? "Enter at least one valid supplier cost to see the estimate."
                              : `Selling price ${preorderSellingPrice.toFixed(2)} − total supplier cost ${preorderTotalCost.toFixed(2)} = ${preorderProfit?.toFixed(2)}. ESTIMATED gross profit: it excludes every other business expense (fees, packaging, local delivery, returns) and is never treated as confirmed net profit.`}
                      </span>
                    </div>

                    <span className="field-note">
                      Changing this product’s fulfilment mode does not rewrite existing orders: each order keeps the
                      type, costs and delivery window it was placed with.
                    </span>
                  </div>
                )}
              </div>
            </section>
            <section className="card">
              <div className="section-title">
                <h2>Share preview</h2>
              </div>
              <div style={{ display: "grid", gap: 12 }}>
                <div className="product-cell">
                  {photos[0]?.url ? (
                    <img className="product-thumb" src={photos[0].url} alt="" />
                  ) : (
                    <div className="product-thumb empty">
                      <ImagePlus size={18} />
                    </div>
                  )}
                  <div>
                    <b>{form.name || "Your product name"}</b>
                    <div className="tag">{form.price ? formatMoney(form.price, "NGN") : "Selling price (NGN)"}</div>
                  </div>
                </div>
                <div className="notice">
                  <Link2 size={15} />
                  <span>
                    {STOREFRONT_URL
                      ? `${STOREFRONT_URL}/products/${form.slug.trim() || slugifyProduct(form.name) || "product-name"}`
                      : "Set NEXT_PUBLIC_STOREFRONT_URL to generate public links."}
                  </span>
                </div>
              </div>
            </section>
            <section className="card">
              <div className="section-title">
                <h2>
                  <QrCode size={16} style={{ verticalAlign: "middle", marginRight: 6 }} />
                  QR codes
                </h2>
              </div>
              {productQrNotice && <div className="notice">{productQrNotice}</div>}
              {productQr && (
                <div style={{ display: "grid", gap: 12 }}>
                  <div className="helper">
                    Permanent codes: the same QR for every customer. Neither code embeds a price or a transaction
                    reference — the storefront resolves both when scanned.
                  </div>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
                      gap: 16,
                    }}
                  >
                    {[
                      {
                        key: "identity" as const,
                        title: "Product identity",
                        note: "Opens the product page",
                        url: productQr.identityUrl,
                        dataUrl: productQr.identityQr,
                        file: `product-${qrSlug}-identity.png`,
                      },
                      {
                        key: "payment" as const,
                        title: "Payment",
                        note: "Opens checkout for this product",
                        url: productQr.paymentUrl,
                        dataUrl: productQr.paymentQr,
                        file: `product-${qrSlug}-payment.png`,
                      },
                    ].map((entry) => (
                      <div
                        key={entry.key}
                        style={{ textAlign: "center", display: "grid", gap: 6, justifyItems: "center" }}
                      >
                        <img
                          src={entry.dataUrl}
                          alt={`${entry.title} QR code`}
                          width={168}
                          height={168}
                          style={{
                            borderRadius: 8,
                            border: "1px solid var(--line, rgba(127,127,127,0.35))",
                            background: "#fff",
                          }}
                        />
                        <b style={{ fontSize: 13 }}>{entry.title}</b>
                        <span className="helper" style={{ fontSize: 11 }}>
                          {entry.note}
                        </span>
                        <span style={{ fontSize: 11, overflowWrap: "anywhere", opacity: 0.75 }}>{entry.url}</span>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
                          <button
                            type="button"
                            className="button ghost"
                            onClick={() => void navigator.clipboard?.writeText(entry.url)}
                          >
                            <Copy size={13} /> Copy
                          </button>
                          <button
                            type="button"
                            className="button ghost"
                            onClick={() => downloadQrDataUrl(entry.dataUrl, entry.file)}
                          >
                            <Download size={13} /> Download
                          </button>
                          <button
                            type="button"
                            className="button ghost"
                            onClick={() => printQrDataUrl(entry.dataUrl, entry.url)}
                          >
                            <Printer size={13} /> Print
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
            <div className="actions" style={{ flexDirection: "column", alignItems: "stretch" }}>
              <button className="button" type="submit" disabled={saving || processingImages || !SUPABASE_CONFIGURED}>
                <Save size={15} />
                {saving ? "Saving…" : processingImages ? "Checking images…" : "Save draft"}
              </button>
              <button
                className="button ghost"
                type="button"
                disabled={saving || processingImages || !SUPABASE_CONFIGURED}
                onClick={() => void save("current")}
              >
                {saving ? "Saving…" : processingImages ? "Checking images…" : "Save changes"}
              </button>
              <button
                className="button primary"
                type="button"
                disabled={saving || processingImages || !SUPABASE_CONFIGURED}
                onClick={() => void save("published")}
              >
                <Check size={15} />
                {saving ? "Publishing…" : processingImages ? "Checking images…" : "Publish product"}
              </button>
              {saving && (
                <div className="helper" style={{ textAlign: "center" }}>
                  <LoaderCircle size={13} style={{ verticalAlign: "middle", marginRight: 5 }} />
                  {uploadProgress.total > 0
                    ? `Preparing or uploading product images/backgrounds ${uploadProgress.complete}/${uploadProgress.total}…`
                    : "Wait for database confirmation."}
                </div>
              )}
            </div>
          </aside>
        </div>
      </form>
    </>
  );
}
