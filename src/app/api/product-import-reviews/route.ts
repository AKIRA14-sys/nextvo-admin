import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Product import review queue.
 *
 *   GET   — list candidates (default: pending, newest first).
 *   PATCH — record the owner's decision on one candidate.
 *
 * What this route deliberately does *not* do: it never inserts a row into `products`.
 * "Approve" in this system means the candidate was handed to the existing product
 * editor, where the owner still sets the selling price, confirms stock and publishes.
 * The queue records that hand-off (`handed_off`) — it does not publish.
 *
 * `rejected` is terminal for the candidate; a fresh prepare for the same source product
 * is allowed afterwards, because the partial unique index only covers `pending`.
 */

const patchSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(["handed_off", "rejected"]),
  note: z.string().trim().max(500).optional(),
});

export async function GET(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const status = request.nextUrl.searchParams.get("status") ?? "pending";
  if (!/^(pending|handed_off|rejected)$/.test(status)) {
    return json({ error: "status must be pending, handed_off or rejected." }, 400);
  }
  const limit = Math.min(Math.max(Number(request.nextUrl.searchParams.get("limit") ?? 25) || 25, 1), 100);

  const { data, error } = await context.supabase
    .from("nextvo_product_import_reviews")
    .select("id,status,product,supplier,research,estimate,source_product_id,created_at,decided_at,decision_note")
    .eq("status", status)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return json({ error: error.message }, 500);
  return json({ reviews: data ?? [] });
}

export async function PATCH(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }
  const parsed = patchSchema.safeParse(raw);
  if (!parsed.success) return json({ error: parsed.error.issues[0]?.message ?? "That decision was not valid." }, 400);

  const { id, status, note } = parsed.data;

  // Only a pending candidate can be decided, and the decision is recorded with who made
  // it and when — the same rule the approval centre follows.
  const { data: existing } = await context.supabase
    .from("nextvo_product_import_reviews")
    .select("id,status")
    .eq("id", id)
    .maybeSingle();
  if (!existing) return json({ error: "That candidate no longer exists." }, 404);
  if ((existing as { status: string }).status !== "pending") {
    return json({ error: "That candidate has already been decided." }, 409);
  }

  const { data, error } = await context.supabase
    .from("nextvo_product_import_reviews")
    .update({
      status,
      decided_at: new Date().toISOString(),
      decided_by: context.user.id,
      decision_note: note ?? null,
    })
    .eq("id", id)
    .eq("status", "pending")
    .select("id,status,decided_at")
    .single();
  if (error) return json({ error: error.message }, 500);
  return json({ review: data });
}
