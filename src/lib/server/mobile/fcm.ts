import { createSign } from "node:crypto";

/**
 * Firebase Cloud Messaging, HTTP v1, with no extra dependency.
 *
 * The server needs to tell one authenticated owner's devices that a call is ringing. FCM
 * is the only mechanism Android delivers reliably when the app is not in the foreground,
 * and the HTTP v1 API needs an OAuth2 access token minted from a service-account key.
 * Rather than pulling in the Firebase admin SDK (a large dependency for two HTTP calls),
 * this file builds the RS256 assertion with `node:crypto` and exchanges it at Google's
 * token endpoint. The access token is cached in memory until shortly before it expires.
 *
 * What this file does NOT do: decide whether a call should ring. The existing notification
 * gate and the per-owner daily cap remain authoritative; this only delivers a ring that
 * the database has already created.
 *
 * Secrets: the service-account private key is read from the environment and is never
 * returned, logged, or sent anywhere except the two Google endpoints below.
 */

export type FirebaseConfig = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const FCM_ENDPOINT = "https://fcm.googleapis.com/v1/projects";

/**
 * Reads the service account from either one JSON variable or three discrete ones.
 *
 * `FIREBASE_SERVICE_ACCOUNT_JSON` is the copy-paste path from the Firebase console.
 * `FIREBASE_PRIVATE_KEY` in a Vercel environment usually arrives with literal `\n`
 * sequences, so those are turned back into newlines. A config that is not usable is
 * reported as `null` rather than throwing, so a push failure degrades to "no ring
 * delivered" and never breaks the call record.
 */
export function readFirebaseConfig(env: Record<string, string | undefined> = process.env): FirebaseConfig | null {
  const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const projectId = typeof parsed.project_id === "string" ? parsed.project_id.trim() : "";
      const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
      const privateKey = typeof parsed.private_key === "string" ? parsed.private_key.trim() : "";
      if (projectId && clientEmail && privateKey.includes("PRIVATE KEY")) {
        return { projectId, clientEmail, privateKey };
      }
    } catch {
      // Fall through to the discrete variables; a malformed JSON is not fatal.
    }
  }

  const projectId = env.FIREBASE_PROJECT_ID?.trim() || "";
  const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim() || "";
  const privateKey = (env.FIREBASE_PRIVATE_KEY || "").trim().replace(/\\n/g, "\n");
  if (projectId && clientEmail && privateKey.includes("PRIVATE KEY")) {
    return { projectId, clientEmail, privateKey };
  }
  return null;
}

export function fcmConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return readFirebaseConfig(env) !== null;
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64").replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/** Builds the signed JWT assertion Google exchanges for an access token. */
export function buildAssertion(config: FirebaseConfig, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: config.clientEmail,
      scope: FCM_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(config.privateKey);
  return `${signingInput}.${base64url(signature)}`;
}

type CachedToken = { token: string; expiresAtMs: number };
const tokenCache = new Map<string, CachedToken>();

/** Visible for tests: clears the in-memory access-token cache. */
export function clearFcmTokenCache(): void {
  tokenCache.clear();
}

/**
 * Returns a cached access token, or mints a new one.
 *
 * The cache key is the service-account email, so two projects in one process cannot
 * borrow each other's token. A token is considered stale a minute before Google expires
 * it, which avoids racing the expiry on a slow request.
 */
export async function getFcmAccessToken(
  config: FirebaseConfig,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
  const nowMs = (options.now ?? Date.now)();
  const cached = tokenCache.get(config.clientEmail);
  if (cached && cached.expiresAtMs > nowMs + 60_000) {
    return { ok: true, token: cached.token };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const assertion = buildAssertion(config, Math.floor(nowMs / 1000));
    const response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return { ok: false, message: `Google rejected the service-account assertion (HTTP ${response.status}).` };
    }
    const payload = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) {
      return { ok: false, message: "Google returned no access token." };
    }
    const lifetimeMs = Math.max(60, Number(payload.expires_in ?? 3600)) * 1000;
    tokenCache.set(config.clientEmail, { token: payload.access_token, expiresAtMs: nowMs + lifetimeMs });
    return { ok: true, token: payload.access_token };
  } catch (error) {
    return {
      ok: false,
      message: `Could not reach Google's token endpoint: ${error instanceof Error ? error.message : "unknown error"}`,
    };
  }
}

export type PushResultStatus = "sent" | "invalid_token" | "failed";

export type PushSendResult = {
  index: number;
  status: PushResultStatus;
  /** Short, token-free description suitable for a log line or an event row. */
  detail?: string;
};

export type PushOptions = {
  config?: FirebaseConfig | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Message time to live. Clamped to FCM's accepted 0..2419200 seconds. */
  ttlSeconds?: number;
};

/**
 * Sends one data-only message to each token.
 *
 * Data-only on purpose: an incoming call is drawn by the app's own full-screen activity,
 * not by a tray notification the user would have to tap. `android.priority = HIGH` is
 * what lets a data message wake the device in Doze; it is not a guarantee of delivery on
 * every OEM build, which is why the app also polls while it is open.
 *
 * Tokens are never included in a result, a log line or an error message. A token is a
 * capability to ring a phone, and a log that contains one is a leak.
 */
export async function sendDataMessage(
  tokens: string[],
  data: Record<string, string>,
  options: PushOptions = {},
): Promise<{ configured: boolean; results: PushSendResult[]; message?: string }> {
  const config = options.config === undefined ? readFirebaseConfig() : options.config;
  if (!config) {
    return { configured: false, results: [], message: "FCM is not configured." };
  }
  if (tokens.length === 0) return { configured: true, results: [] };

  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const ttl = Math.min(Math.max(Math.round(options.ttlSeconds ?? 60), 0), 2_419_200);

  const tokenResult = await getFcmAccessToken(config, { fetchImpl, now });
  if (!tokenResult.ok) {
    return {
      configured: true,
      results: tokens.map((_, index) => ({ index, status: "failed" as const, detail: tokenResult.message })),
      message: tokenResult.message,
    };
  }

  const endpoint = `${FCM_ENDPOINT}/${encodeURIComponent(config.projectId)}/messages:send`;
  const results: PushSendResult[] = [];

  for (const [index, registrationToken] of tokens.entries()) {
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenResult.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token: registrationToken,
            data,
            android: { priority: "HIGH", ttl: `${ttl}s` },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (response.ok) {
        results.push({ index, status: "sent" });
        continue;
      }

      let code = "";
      let status = "";
      try {
        const body = (await response.json()) as {
          error?: { status?: string; message?: string; details?: Array<{ errorCode?: string }> };
        };
        code = body.error?.details?.find((entry) => entry?.errorCode)?.errorCode ?? "";
        status = body.error?.status ?? "";
      } catch {
        // A non-JSON error body is still an error; fall through with the HTTP status.
      }

      if (response.status === 404 || code === "UNREGISTERED" || status === "NOT_FOUND") {
        results.push({
          index,
          status: "invalid_token",
          detail: "FCM reports the registration token is no longer valid.",
        });
      } else {
        results.push({
          index,
          status: "failed",
          detail: `FCM rejected the message (HTTP ${response.status}${code ? `, ${code}` : ""}).`,
        });
      }
    } catch (error) {
      results.push({
        index,
        status: "failed",
        detail: `Could not reach FCM: ${error instanceof Error ? error.message : "unknown error"}`,
      });
    }
  }

  return { configured: true, results };
}
