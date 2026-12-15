import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { createAnonClient, json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { isAuthorizedAdmin, SUPABASE_CONFIGURED } from "@/lib/supabase/config";

/**
 * POST /api/mobile/auth/login — exchange email + password for a Supabase session.
 *
 * The app holds a Supabase access token and refresh token in Android's
 * EncryptedSharedPreferences. This route exists so the login itself goes through the same
 * administrator rule as every other route: a valid Supabase account that is not an admin
 * receives 403 and no token. Without this check a shopper could sign in here and then
 * discover on the first call that the app is useless to them — or worse, a weaker route
 * would have handed out a session.
 *
 * The route is stateless: it does not set cookies and does not persist the session.
 * A missing Supabase configuration answers 503, not a stack trace.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 4 * 1024;

const bodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(200),
});

export async function POST(request: Request) {
  if (!SUPABASE_CONFIGURED) {
    return json({ error: "Supabase is not configured." }, 503);
  }

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes: maxBodyBytes,
      contentType: "application/json",
      contentTypeMessage: "Send JSON.",
      invalidJsonMessage: "Provide valid JSON.",
    });
  } catch (error) {
    const status = error instanceof BodyLimitError ? error.status : 400;
    return json({ error: error instanceof Error ? error.message : "Invalid request." }, status);
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: "Enter your administrator email and password." }, 400);
  }

  const supabase = createAnonClient();
  let session: { access_token?: string; refresh_token?: string; expires_in?: number; user?: { id?: string } } | null =
    null;

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: parsed.data.email,
      password: parsed.data.password,
    });
    if (error || !data.session || !data.user) {
      // One message for a wrong password and an unknown account: distinguishing them
      // would let anyone test whether an email is registered.
      return json({ error: "Those credentials were not accepted." }, 401);
    }
    session = data.session;
    if (!isAuthorizedAdmin(data.user)) {
      // The session is real but this account is not an administrator. Revoke it before
      // refusing so a non-admin cannot keep a working token from this route.
      try {
        await supabase.auth.admin.signOut(data.session.access_token, "local");
      } catch {
        // The refusal below stands even if revocation could not reach Supabase.
      }
      return json({ error: "Administrator access required." }, 403);
    }
  } catch (error) {
    console.error("[mobile/auth/login] sign-in failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return json({ error: "Sign-in could not be completed. Try again." }, 502);
  }

  return json({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in ?? 3600,
    token_type: "bearer",
  });
}

/** GET — tells the app whether a bearer token it already holds is still accepted. */
export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;
  return json({ ok: true, admin: { id: context.user.id, email: context.user.email ?? null } });
}
