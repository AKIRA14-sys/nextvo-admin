import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { runDiscovery, MAX_DISCOVERY_LIMIT } from "@/lib/server/suppliers/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A discovery fetches a listing page plus a bounded number of detail pages, each paced.
export const maxDuration = 60;

/**
 * POST /api/suppliers/discover — run one supplier discovery from the admin UI.
 *
 * Admin-only, like every Zenitsu and supplier route. The same service the ZENITSU
 * `discover_supplier_products` tool calls runs here, so the dashboard and the assistant
 * cannot drift into two different crawlers.
 *
 * This never writes to `products`: it stores supplier listings and records the run.
 */

const bodySchema = z.object({
  source: z.enum(["ebizan", "international"]),
  query: z.string().trim().max(200).optional(),
  category: z.string().trim().max(80).optional(),
  limit: z.number().int().min(1).max(MAX_DISCOVERY_LIMIT).optional(),
  detailPages: z.number().int().min(0).max(8).optional(),
});

export async function POST(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? "That discovery request was not valid." }, 400);
  }
  const { source, query, category, limit, detailPages } = parsed.data;
  if (!query && !category) {
    return json({ error: "Give a product query or a category to search for." }, 400);
  }

  const outcome = await runDiscovery({
    supabase: context.supabase,
    source,
    query,
    category,
    limit: limit ?? 12,
    detailPages: detailPages ?? 3,
    env: process.env,
  });

  if (outcome.status === "completed") return json({ outcome }, 200);
  if (outcome.status === "rate_limited") return json({ error: outcome.error, outcome }, 429, { "Retry-After": "3600" });
  if (outcome.status === "misconfigured") return json({ error: outcome.error, outcome }, 503);
  return json({ error: outcome.error, outcome }, 502);
}
