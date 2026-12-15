import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { createAnonClient, json } from "@/lib/server/mobile/auth";
import { isAuthorizedAdmin, SUPABASE_CONFIGURED } from "@/lib/supabase/config";

/**
 * POST /api/mobile/auth/refresh — exchange a refresh token for a new session.
 *
 * The standard Supabase refresh flow, proxied so the app has one consistent error shape
 * and so admin rights are re-checked on every refresh: an account whose admin role was
 * removed stops working at the next refresh rather than at the token's natural expiry.
 *
 * A rejected refresh token answers 401 and nothing else; the app then returns to the
 * sign-in screen exactly once. It must never retry in a loop with a token the server
 * has already refused, which is why this route never answers 5xx for a bad token.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 4 * 1024;

const bodySchema = z.object({
  refresh_token: z.string().trim().min(10).max(2048),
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
  if (!parsed.success) return json({ error: "A refresh token is required." }, 400);

  const supabase = createAnonClient();
  try {
    const { data, error } = await supabase.auth.refreshSession({ refresh_token: parsed.data.refresh_token });
    if (error || !data.session || !data.user) {
      return json({ error: "Your session has expired. Sign in again." }, 401);
    }
    if (!isAuthorizedAdmin(data.user)) {
      try {
        await supabase.auth.admin.signOut(data.session.access_token, "local");
      } catch {
        // The 403 stands even if revocation could not reach Supabase.
      }
      return json({ error: "Administrator access required." }, 403);
    }
    return json({
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_in: data.session.expires_in ?? 3600,
      token_type: "bearer",
    });
  } catch (error) {
    // A network failure reaching Supabase is genuinely retryable; a refused token is
    // not, and is handled above with a 401.
    console.error("[mobile/auth/refresh] failed", { message: error instanceof Error ? error.message : "unknown" });
    return json({ error: "Could not refresh the session. Check the connection and try again." }, 502);
  }
}
