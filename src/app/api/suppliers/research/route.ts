import type { NextRequest } from "next/server";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { matchResearchToSuppliers } from "@/lib/server/suppliers/service";
import { classifySourcing, prioritiseBySourcing, signalsFromMatch } from "@/lib/server/suppliers/priority";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET  /api/suppliers/research          — stored research rows, newest first.
 * GET  /api/suppliers/research?id=<uuid> — one row with its matches.
 * POST /api/suppliers/research          — { research_id } to (re)run supplier matching.
 *
 * Matching is a read-and-record operation: it never changes a listing, never creates a
 * product, and a run with no matches reports zero rather than inventing one.
 */

export async function GET(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const id = request.nextUrl.searchParams.get("id");
  if (id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "That research id is not valid." }, 400);
    const { data, error } = await context.supabase
      .from("nextvo_product_research")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) return json({ error: error.message }, 500);
    if (!data) return json({ error: "That research row does not exist." }, 404);

    const { data: matches, error: matchError } = await context.supabase
      .from("nextvo_product_matches")
      .select(
        "id,research_product_key,match_class,confidence,evidence,last_checked_at,supplier_product:nextvo_supplier_products(id,name,price,currency,stock_status,source_url,images,moq,shipping,brand,sku,supplier:nextvo_suppliers(name,location,country))",
      )
      .eq("research_id", id)
      .order("confidence", { ascending: false })
      .limit(100);

    // Sourcing priorities: Ibadan in-stock → other Nigerian → international → unknown
    // location, with confidence preserved inside each tier (stable sort). Evidence
    // only — a seller with no published location stays "unknown", never "Nigerian".
    const ordered = prioritiseBySourcing(matches ?? [], (row) => classifySourcing(signalsFromMatch(row)));

    return json({ research: data, matches: matchError ? [] : ordered, matches_error: matchError?.message });
  }

  const limit = Math.min(Math.max(Number(request.nextUrl.searchParams.get("limit") ?? 25) || 25, 1), 100);
  const { data, error } = await context.supabase
    .from("nextvo_product_research")
    .select("id,query,category,intent,source,researched_at")
    .order("researched_at", { ascending: false })
    .limit(limit);
  if (error) return json({ error: error.message }, 500);
  return json({ research: data ?? [] });
}

export async function POST(request: NextRequest) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }
  const researchId = (raw as { research_id?: unknown })?.research_id;
  if (typeof researchId !== "string" || !/^[0-9a-f-]{36}$/i.test(researchId)) {
    return json({ error: "Provide a research_id." }, 400);
  }

  const outcome = await matchResearchToSuppliers(context.supabase, { researchId });
  if (!outcome.ok) return json({ error: outcome.error ?? "Matching failed." }, 502);
  return json({ outcome });
}
