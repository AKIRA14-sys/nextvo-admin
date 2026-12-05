import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Service-role Supabase client for server-only flows that act on behalf of a system,
 * not a signed-in administrator — currently the payment webhook, which is called by the
 * payment provider and has no admin session.
 *
 * This is the only place the service-role key is read. It is deliberately not exported
 * as a constant, is never referenced from a `"use client"` module, and returns null when
 * the key is absent so every caller can degrade explicitly instead of crashing.
 *
 * The browser continues to use only the publishable/anon key.
 */
export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceRoleKey) return null;
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
