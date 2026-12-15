import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";

/**
 * The phone's push registration.
 *
 * POST registers (or refreshes) this installation's FCM token; DELETE revokes it. Both go
 * through the definer functions in 20261215100000_nextvo_zenitsu_mobile.sql, so the token
 * shape is validated in Postgres and every row is scoped to `auth.uid()` — a signed-in
 * client cannot write another admin's device row, and the table has no client write grant.
 *
 * Only this owner's tokens can ever ring this owner's phone: the dispatcher selects
 * devices by `admin_id = session.admin_id` and nothing else.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 8 * 1024;

const registerSchema = z.object({
  token: z.string().trim().min(20).max(4096),
  device_name: z.string().trim().max(80).optional(),
  app_version: z.string().trim().max(40).optional(),
  platform: z.literal("android").optional(),
});

type DeviceRow = {
  id: string;
  platform: string;
  active: boolean;
  device_name: string | null;
  app_version: string | null;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
};

/** Shape returned to the app: no token echoed back, only the device record. */
function deviceView(row: DeviceRow) {
  return {
    id: row.id,
    platform: row.platform,
    active: row.active,
    deviceName: row.device_name,
    appVersion: row.app_version,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

/** GET — this admin's registered devices. */
export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const { data, error } = await context.supabase
    .from("nextvo_push_devices")
    .select("id, platform, active, device_name, app_version, created_at, last_seen_at, revoked_at")
    .order("last_seen_at", { ascending: false })
    .limit(20);

  if (error) {
    console.error("[mobile/devices] list failed", { code: error.code });
    return json({ error: "Devices could not be loaded." }, 500);
  }

  const devices = ((data ?? []) as DeviceRow[]).map(deviceView);
  return json({ devices });
}

/** POST — register or refresh this device's push token. */
export async function POST(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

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

  const parsed = registerSchema.safeParse(raw);
  if (!parsed.success) return json({ error: "A push token is required." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_push_device_register", {
    p_token: parsed.data.token,
    p_device_name: parsed.data.device_name ?? null,
    p_app_version: parsed.data.app_version ?? null,
    p_platform: parsed.data.platform ?? "android",
  });

  if (error) {
    console.error("[mobile/devices] register failed", { code: error.code });
    return json({ error: "This device could not be registered." }, 500);
  }

  const row = (Array.isArray(data) ? data[0] : data) as DeviceRow | null;
  if (!row) return json({ error: "This device could not be registered." }, 500);

  return json({ device: deviceView(row) });
}

const deleteSchema = z.object({ token: z.string().trim().min(20).max(4096) });

/** DELETE — revoke this device's token (signing out, or FCM rotated it). */
export async function DELETE(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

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

  const parsed = deleteSchema.safeParse(raw);
  if (!parsed.success) return json({ error: "A push token is required." }, 400);

  const { data, error } = await context.supabase.rpc("nextvo_push_device_revoke", {
    p_token: parsed.data.token,
  });

  if (error) {
    console.error("[mobile/devices] revoke failed", { code: error.code });
    return json({ error: "This device could not be signed out of push." }, 500);
  }

  // `revoked: false` means the token was not this admin's active device: still a 200,
  // because the caller's goal (that token no longer rings) is achieved either way.
  return json({ revoked: Boolean(data) });
}
