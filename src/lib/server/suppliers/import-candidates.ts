/**
 * Product import candidates — the bridge between research and the existing import flow.
 *
 * A candidate is a *proposal*, not a product. Nothing here publishes to the storefront or
 * touches prices; the owner reviews and approves in the existing import review queue, and
 * only their approval creates anything. Every estimated figure carries the assumptions
 * that produced it, stored in the row rather than implied.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export type ImportCandidateInput = {
  adminId: string;
  supplierProductId: string;
  researchId?: string | null;
  product: {
    name: string;
    description: string | null;
    images: Array<{ url: string; source: string }>;
    category: string | null;
    variants: Array<Record<string, unknown>>;
  };
  supplier: {
    name: string;
    url: string;
    country: string | null;
    location: string | null;
  };
  pricing: {
    supplierPrice: number | null;
    currency: string;
    estimatedSellingPriceNgn: number | null;
    estimatedGrossMargin: number | null;
    assumptions: string[];
    stock: Record<string, unknown>;
    moq: Record<string, unknown>;
    shipping: Record<string, unknown>;
  };
  source: {
    sourceUrl: string;
    supplierPlatform: string;
    researchedAt: string | null;
    discoveredAt: string | null;
  };
};

/**
 * A selling-price estimate is only prepared when a supplier price and a currency exist,
 * and the FX/margin assumptions are recorded with it. The reference rate is a
 * configuration value the owner can adjust; it is never invented per candidate.
 */
export function buildCandidatePayload(input: ImportCandidateInput): {
  payload: Record<string, unknown>;
  assumptions: string[];
} {
  const assumptions = [...input.pricing.assumptions];
  const { supplierPrice, currency, estimatedSellingPriceNgn, estimatedGrossMargin } = input.pricing;

  const canEstimate =
    supplierPrice !== null && supplierPrice !== undefined && currency && estimatedSellingPriceNgn !== null;

  const payload: Record<string, unknown> = {
    product: input.product,
    supplier: input.supplier,
    pricing: {
      supplierPrice: supplierPrice ?? null,
      currency,
      // An unestimated price is stored as explicitly unknown, never as zero.
      estimatedSellingPriceNgn: canEstimate ? estimatedSellingPriceNgn : null,
      estimatedGrossMargin: canEstimate ? estimatedGrossMargin : null,
      estimateAvailable: canEstimate,
      stock: input.pricing.stock,
      moq: input.pricing.moq,
      shipping: input.pricing.shipping,
    },
    source: input.source,
  };

  if (!canEstimate) {
    assumptions.push(
      "No selling-price estimate was prepared: the supplier price or market reference needed for one is missing.",
    );
  }

  return { payload, assumptions };
}

/**
 * Stores a candidate for review. The status is always `pending_review`: there is no code
 * path in this module that approves, publishes or prices anything.
 */
export async function createImportCandidate(
  supabase: SupabaseClient,
  input: ImportCandidateInput,
): Promise<{ ok: true; candidateId: string } | { ok: false; message: string }> {
  const { payload, assumptions } = buildCandidatePayload(input);

  const { data, error } = await supabase
    .from("nextvo_import_candidates")
    .insert({
      admin_id: input.adminId,
      supplier_product_id: input.supplierProductId,
      research_id: input.researchId ?? null,
      payload,
      assumptions,
      status: "pending_review",
    })
    .select("id")
    .single();

  if (error || !data) {
    return { ok: false, message: error?.message ?? "Could not save the import candidate." };
  }
  return { ok: true, candidateId: (data as { id: string }).id };
}

/**
 * Lists the review queue for the admin. Approval itself happens in the existing
 * approvals/import screens, not here.
 */
export async function listImportCandidates(
  supabase: SupabaseClient,
  adminId: string,
  status: "pending_review" | "approved" | "rejected" | "all" = "pending_review",
): Promise<Array<Record<string, unknown>>> {
  let query = supabase
    .from("nextvo_import_candidates")
    .select("id, status, payload, assumptions, created_at, reviewed_at, review_note")
    .eq("admin_id", adminId)
    .order("created_at", { ascending: false })
    .limit(50);

  if (status !== "all") query = query.eq("status", status);

  const { data, error } = await query;
  if (error) return [];
  return (data ?? []) as Array<Record<string, unknown>>;
}
