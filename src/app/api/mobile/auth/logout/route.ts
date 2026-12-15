import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";

/**
 * POST /api/mobile/auth/logout — end the session on this device.
 *
 * Revokes the refresh token server-side (scope "local": this device signs out; other
 * installations of the same account are not disturbed) and reports success. The app
 * clears its token store and its push registration whatever this returns, so a network
 * failure here still signs the device out locally; the server-side token then expires on
 * its own.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  let revoked = false;
  try {
    // `auth.admin.signOut(jwt, scope)` posts to GoTrue's logout endpoint with the user's
    // token, which revokes the refresh token. The admin flag lives in app_metadata and is
    // re-checked by the platform, so this does not use the service-role key.
    const { error } = await context.supabase.auth.admin.signOut(context.token, "local");
    revoked = !error;
  } catch {
    revoked = false;
  }

  return json({ ok: true, revoked });
}
