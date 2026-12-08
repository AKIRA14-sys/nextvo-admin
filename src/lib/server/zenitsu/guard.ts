import { NextResponse } from "next/server";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

/**
 * One admin guard for every Zenitsu route.
 *
 * Extracted so there is exactly one place that decides who may talk to Zenitsu. Seven
 * copies of this check would eventually be six copies and one mistake.
 */

export const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" } as const;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

export type AdminContext = { supabase: SupabaseClient; user: User } | { response: NextResponse };

export async function requireAdmin(headers: Record<string, string> = {}): Promise<AdminContext> {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return { response: json({ error: "Supabase is not configured." }, 503, headers) };

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) {
    return { response: json({ error: "Administrator access required." }, 403, headers) };
  }

  return { supabase, user };
}

export function isDenied(context: AdminContext): context is { response: NextResponse } {
  return "response" in context;
}
