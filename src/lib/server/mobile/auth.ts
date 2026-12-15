import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { isAuthorizedAdmin, SUPABASE_CONFIGURED, SUPABASE_KEY, SUPABASE_URL } from "@/lib/supabase/config";

/**
 * Bearer authentication for the Android client.
 *
 * The web admin authenticates with a Supabase cookie session. An APK has no cookie jar,
 * so the mobile routes accept a Supabase access token in the `Authorization` header and
 * verify it with the same `isAuthorizedAdmin` rule the web guard uses. There is no
 * second, weaker mobile path: a valid customer account is refused with 403 exactly as it
 * would be on a Zenitsu web route.
 *
 * The per-request Supabase client carries the caller's own JWT. That matters for more
 * than authentication: every query it makes runs through RLS and the definer functions
 * re-check `nextvo_is_admin()`, so `auth.uid()` inside the database is the signed-in
 * owner. A bug in a route therefore cannot widen access beyond what the owner already
 * has. The service-role client is never constructed from anything in this file.
 */

export const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" } as const;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** Reads a bearer token from an Authorization header. Returns null when absent/malformed. */
export function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")?.trim() ?? "";
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const token = match?.[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

/**
 * Creates a Supabase client bound to one user's access token.
 *
 * supabase-js adds `apikey` on every request and only sets `Authorization` when the
 * caller has not set one, so the explicit global header here is what forwards the user's
 * JWT on REST, RPC and `auth.getUser(jwt)` alike. Sessions are never persisted or
 * refreshed in the server process: the token belongs to the request, and the app owns
 * refresh through `/api/mobile/auth/refresh`.
 */
export function createUserClient(token: string): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** An anonymous client with no user context, used only by the sign-in and refresh routes. */
export function createAnonClient(): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export type MobileContext = { supabase: SupabaseClient; user: User; token: string } | { response: NextResponse };

export function isMobileDenied(context: MobileContext): context is { response: NextResponse } {
  return "response" in context;
}

/**
 * The one guard for every bearer-authenticated mobile route.
 *
 * Order of checks is deliberate and fails closed:
 *   1. Supabase configured? A deployment without it answers 503, not a confusing 401.
 *   2. Bearer token present and shaped right? 401.
 *   3. Does Supabase accept the token as a real, unexpired session? 401.
 *   4. Is that user an administrator? 403.
 *
 * The token is verified with `auth.getUser(token)` rather than decoded locally: a JWT
 * payload can claim anything, and only the auth server can say whether the session is
 * still valid.
 */
export async function requireMobileAdmin(request: Request): Promise<MobileContext> {
  if (!SUPABASE_CONFIGURED) {
    return { response: json({ error: "Supabase is not configured." }, 503) };
  }

  const token = readBearerToken(request);
  if (!token) {
    return { response: json({ error: "Sign in is required." }, 401) };
  }

  const supabase = createUserClient(token);

  let user: User | null = null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (!error) user = data.user ?? null;
  } catch {
    // A network failure verifying the token is treated as an unauthenticated request.
    user = null;
  }

  if (!user) {
    return { response: json({ error: "Your session is no longer valid. Sign in again." }, 401) };
  }
  if (!isAuthorizedAdmin(user)) {
    return { response: json({ error: "Administrator access required." }, 403) };
  }

  return { supabase, user, token };
}
