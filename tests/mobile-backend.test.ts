/**
 * Tests for the mobile backend additions (STEP 16).
 *
 * The SQL suite (tests/sql/db-mobile.test.ts) proves the database behaviour. This file
 * covers what Postgres cannot see: bearer authentication on the mobile routes, validation
 * of bounded bodies, the FCM HTTP v1 request shape and token handling, ring push delivery
 * and de-duplication, summary generation through the gateway, the briefing schedule, and
 * a set of source-shape guarantees for the routes — principally that no mobile route ever
 * constructs a service-role client before identifying the caller, and that a device or a
 * server-origin claim is never taken on trust.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildRingPayload,
  dispatchBriefingCall,
  pushRingingCalls,
  ringPushTtlSeconds,
} from "../src/lib/server/mobile/calls";
import {
  buildAssertion,
  clearFcmTokenCache,
  getFcmAccessToken,
  readFirebaseConfig,
  sendDataMessage,
} from "../src/lib/server/mobile/fcm";
import { nextBriefing, nextLagosHour, BRIEFING_HOURS_LAGOS } from "../src/lib/server/mobile/schedule";
import {
  buildSummaryMessages,
  generateCallSummary,
  parseSummaryReply,
  transcriptForSummary,
  ensureCallSummary,
} from "../src/lib/server/mobile/summaries";

const ROOT = process.cwd();
const read = (relative: string) => readFileSync(join(ROOT, relative), "utf8");
const codeOnly = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
function walk(dir: string, filter: (path: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, filter, out);
    else if (filter(rel)) out.push(rel);
  }
  return out;
}

const MOBILE_ROUTES = walk("src/app/api/mobile", (p) => p.endsWith("route.ts"));

// -------------------------------------------------------------------------------------
// Route inventory and guards
// -------------------------------------------------------------------------------------

test("the mobile backend exposes the routes the app needs", () => {
  for (const route of [
    "src/app/api/mobile/auth/login/route.ts",
    "src/app/api/mobile/auth/refresh/route.ts",
    "src/app/api/mobile/auth/logout/route.ts",
    "src/app/api/mobile/devices/route.ts",
    "src/app/api/mobile/home/route.ts",
    "src/app/api/mobile/settings/route.ts",
    "src/app/api/mobile/diagnostics/route.ts",
    "src/app/api/mobile/calls/route.ts",
    "src/app/api/mobile/calls/ring/route.ts",
    "src/app/api/mobile/calls/turn/route.ts",
    "src/app/api/mobile/calls/history/route.ts",
    "src/app/api/mobile/calls/[id]/route.ts",
    "src/app/api/mobile/calls/[id]/summary/route.ts",
    "src/app/api/mobile/calls/dispatch/route.ts",
    "src/app/api/mobile/chat/route.ts",
    "src/app/api/mobile/conversations/route.ts",
    "src/app/api/mobile/conversations/[id]/route.ts",
    "src/app/api/mobile/approvals/route.ts",
    "src/app/api/mobile/approvals/[id]/decide/route.ts",
    "src/app/api/mobile/speak/route.ts",
  ]) {
    assert.ok(MOBILE_ROUTES.includes(route), `${route} is missing`);
  }
});

test("every mobile route except sign-in/refresh requires an administrator bearer token", () => {
  const publicRoutes = new Set(["src/app/api/mobile/auth/login/route.ts", "src/app/api/mobile/auth/refresh/route.ts"]);
  for (const route of MOBILE_ROUTES) {
    const source = read(route);
    if (publicRoutes.has(route)) {
      assert.match(source, /isAuthorizedAdmin/, `${route} must check admin rights itself`);
      continue;
    }
    assert.match(source, /requireMobileAdmin\(/, `${route} has no mobile admin guard`);
  }
});

test("no mobile route uses the cookie guard or builds a service-role client before checking the caller", () => {
  for (const route of MOBILE_ROUTES) {
    const source = read(route);
    assert.ok(!/requireAdmin\(/.test(source), `${route} must not use the cookie guard`);
    if (!/getSupabaseAdminClient\(\)/.test(source)) continue;
    const buildAt = source.indexOf("getSupabaseAdminClient()");
    const guardAt = source.indexOf("requireMobileAdmin(");
    assert.ok(guardAt >= 0 && guardAt < buildAt, `${route} builds a service-role client before identifying the caller`);
  }
});

test("the bearer guard verifies the token with Supabase rather than decoding it locally", () => {
  const source = read("src/lib/server/mobile/auth.ts");
  assert.match(source, /auth\.getUser\(token\)/, "the token must be verified by the auth server");
  assert.match(source, /isAuthorizedAdmin\(user\)/, "and the same admin rule as the web guard applies");
  assert.match(source, /Bearer/, "it reads a bearer token");
  assert.ok(!/jwtDecode|JSON\.parse\(.*split\("\."\)/.test(source), "a payload can claim anything; do not trust it");
  assert.ok(!/SERVICE_ROLE|service_role/.test(source), "the guard never touches the service role key");
});

test("the logout and refresh routes use GoTrue's user-scoped sign-out, never the service key", () => {
  for (const route of ["src/app/api/mobile/auth/logout/route.ts", "src/app/api/mobile/auth/refresh/route.ts"]) {
    const source = read(route);
    assert.ok(!/SUPABASE_SERVICE_ROLE_KEY|getSupabaseAdminClient/.test(source), `${route} must not use service role`);
  }
  assert.match(read("src/app/api/mobile/auth/logout/route.ts"), /signOut\(context\.token, "local"\)/);
});

// -------------------------------------------------------------------------------------
// Route behaviour: the ring, turn and devices routes
// -------------------------------------------------------------------------------------

test("the mobile turn route records a device origin, never a client-chosen one", () => {
  const source = read("src/app/api/mobile/calls/turn/route.ts");
  // The origin is one of two literals chosen by the server schema, not the raw body value.
  assert.match(source, /const origin = source === "device" \? "device" : "typed"/);
  assert.match(source, /p_origin: origin/);
  assert.ok(!/p_origin:\s*parsed\.data\.(source|origin)/.test(source), "origin must never be the raw client value");
  // The engine and permission set are shared with the web call, not re-implemented.
  assert.match(source, /runZenitsuTurn/);
  assert.match(source, /allowed:\s*CALL_TOOLS/);
  assert.match(source, /callSessionId:\s*sessionId/);
  // Server origin only when the service-role client actually wrote the answer.
  assert.match(source, /p_origin: serverOrigin \? "server" : "typed"/);
  // The 15-minute cap is enforced here too.
  assert.match(source, /MAX_CALL_SECONDS/);
});

test("the mobile turn route does not import the approval decision RPC", () => {
  const source = read("src/app/api/mobile/calls/turn/route.ts");
  assert.ok(!source.includes("nextvo_zenitsu_decide_approval"), "a call can raise an approval but never decide one");
});

test("the mobile ring route scopes reads through the owner-filtered view and never answers twice", () => {
  const source = read("src/app/api/mobile/calls/ring/route.ts");
  assert.match(source, /nextvo_incoming_calls/, "reads go through the owner-filtered view");
  assert.match(source, /nextvo_call_answer/);
  assert.match(source, /nextvo_call_decline/);
  assert.match(source, /nextvo_call_mark_missed/);
  // A failed answer is a 409 for every cause, so it cannot confirm another admin's call id.
  const squashed = source.replace(/\s+/g, " ");
  assert.match(squashed, /no longer ringing\." \}, 409\)/);
});

test("the devices route writes only through the definer functions and never echoes a token", () => {
  const source = read("src/app/api/mobile/devices/route.ts");
  assert.match(source, /nextvo_push_device_register/);
  assert.match(source, /nextvo_push_device_revoke/);
  assert.ok(!/from\("nextvo_push_devices"\)\s*\.\s*insert/.test(source), "no direct insert into the devices table");
  const view = source.slice(source.indexOf("function deviceView"), source.indexOf("export async function GET"));
  assert.ok(!/token/.test(view), "the response view must not include the token");
});

test("the mobile routes share one bounded body reader", () => {
  for (const route of [
    "src/app/api/mobile/calls/ring/route.ts",
    "src/app/api/mobile/calls/turn/route.ts",
    "src/app/api/mobile/devices/route.ts",
    "src/app/api/mobile/settings/route.ts",
  ]) {
    const source = read(route);
    assert.match(source, /parseMobileBody|readBoundedJson/, `${route} must bound its request body`);
    assert.ok(!/request\.json\(\)/.test(source), `${route} must not buffer an unbounded JSON body`);
  }
});

// -------------------------------------------------------------------------------------
// FCM: config, signing, token exchange, message shape
// -------------------------------------------------------------------------------------

test("firebase config is read from one JSON blob or three variables, and never reports a usable config for garbage", () => {
  assert.equal(readFirebaseConfig({}), null);
  assert.equal(readFirebaseConfig({ FIREBASE_SERVICE_ACCOUNT_JSON: "not json" }), null);
  assert.equal(
    readFirebaseConfig({ FIREBASE_PROJECT_ID: "p", FIREBASE_CLIENT_EMAIL: "e@x", FIREBASE_PRIVATE_KEY: "nope" }),
    null,
  );

  const fromParts = readFirebaseConfig({
    FIREBASE_PROJECT_ID: "nextvo-test",
    FIREBASE_CLIENT_EMAIL: "zenitsu@nextvo-test.iam.gserviceaccount.com",
    FIREBASE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----",
  });
  assert.ok(fromParts);
  assert.equal(fromParts?.projectId, "nextvo-test");
  assert.ok(fromParts?.privateKey.includes("\n"), "escaped newlines are restored");

  const fromJson = readFirebaseConfig({
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      project_id: "p2",
      client_email: "e2@x",
      private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    }),
  });
  assert.equal(fromJson?.projectId, "p2");
});

test("the service-account assertion is a signed RS256 JWT addressed to Google's token endpoint", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const assertion = buildAssertion(
    { projectId: "nextvo-test", clientEmail: "zenitsu@nextvo-test.iam.gserviceaccount.com", privateKey: pem },
    1_700_000_000,
  );
  const [header, claims, signature] = assertion.split(".");
  assert.ok(header && claims && signature);
  const decodedHeader = JSON.parse(Buffer.from(header, "base64url").toString());
  const decodedClaims = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.equal(decodedHeader.alg, "RS256");
  assert.equal(decodedClaims.iss, "zenitsu@nextvo-test.iam.gserviceaccount.com");
  assert.equal(decodedClaims.aud, "https://oauth2.googleapis.com/token");
  assert.equal(decodedClaims.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.equal(decodedClaims.exp - decodedClaims.iat, 3600);
  assert.ok(signature.length > 100, "the signature is present");
});

test("an access token is cached until shortly before it expires", async () => {
  clearFcmTokenCache();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const config = {
    projectId: "nextvo-test",
    clientEmail: "cache-test@nextvo-test.iam.gserviceaccount.com",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ access_token: `token-${calls}`, expires_in: 3600 }), { status: 200 });
  }) as unknown as typeof fetch;

  const first = await getFcmAccessToken(config, { fetchImpl, now: () => 1_000_000 });
  const second = await getFcmAccessToken(config, { fetchImpl, now: () => 1_000_000 + 60_000 });
  assert.ok(first.ok && second.ok);
  assert.equal(calls, 1, "the cached token is reused");
  assert.equal(first.ok && first.token, "token-1");

  // Past the refresh margin, a new token is minted.
  const third = await getFcmAccessToken(config, { fetchImpl, now: () => 1_000_000 + 3_600_000 });
  assert.ok(third.ok);
  assert.equal(calls, 2);
});

test("a data message is data-only with high priority, and an unregistered token is reported without leaking the token", async () => {
  clearFcmTokenCache();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const config = {
    projectId: "nextvo-test",
    clientEmail: "send-test@nextvo-test.iam.gserviceaccount.com",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };

  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url.includes("oauth2.googleapis.com")) {
      return new Response(JSON.stringify({ access_token: "access-123", expires_in: 3600 }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ url, body });
    const token = (body.message as { token: string }).token;
    if (token === "dead-token-1234567890") {
      return new Response(
        JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }),
        { status: 404 },
      );
    }
    return new Response(JSON.stringify({ name: "projects/nextvo-test/messages/1" }), { status: 200 });
  }) as unknown as typeof fetch;

  const result = await sendDataMessage(
    ["good-token-1234567890", "dead-token-1234567890"],
    { type: "incoming_call", callId: "c1" },
    { config, fetchImpl, ttlSeconds: 30 },
  );

  assert.equal(result.configured, true);
  assert.deepEqual(
    result.results.map((entry) => entry.status),
    ["sent", "invalid_token"],
  );
  assert.equal(sent.length, 2);
  const message = sent[0].body.message as {
    data: Record<string, string>;
    android: { priority: string; ttl: string };
    notification?: unknown;
  };
  assert.equal(message.android.priority, "HIGH");
  assert.equal(message.android.ttl, "30s");
  assert.deepEqual(message.data, { type: "incoming_call", callId: "c1" });
  assert.equal(message.notification, undefined, "data-only, so the app draws the full-screen call screen itself");

  // The result never contains a token.
  assert.ok(!JSON.stringify(result).includes("good-token"));
  assert.ok(!JSON.stringify(result).includes("dead-token"));
});

test("without FCM configuration a send is reported as not configured rather than throwing", async () => {
  const result = await sendDataMessage(
    ["token-12345678901234567890"],
    { type: "incoming_call", callId: "c1" },
    { config: null },
  );
  assert.equal(result.configured, false);
  assert.deepEqual(result.results, []);
});

// -------------------------------------------------------------------------------------
// Ring payloads and push delivery
// -------------------------------------------------------------------------------------

test("a ring payload carries the call id and reason, with all values as strings", () => {
  const payload = buildRingPayload({
    id: "call-1",
    ring_reason: "New product published: Blender",
    opening_message: "Sir, a new product was published.",
    started_at: "2026-12-15T10:00:00Z",
    ring_expires_at: "2026-12-15T10:00:45Z",
  });
  assert.equal(payload.type, "incoming_call");
  assert.equal(payload.callId, "call-1");
  assert.equal(payload.reason, "New product published: Blender");
  for (const value of Object.values(payload)) assert.equal(typeof value, "string", "FCM data values must be strings");

  const minimal = buildRingPayload({ id: "call-2", ring_reason: "" });
  assert.equal(minimal.reason, "Zenitsu is calling.");
});

test("ring push time-to-live follows the ring expiry within bounds", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  assert.equal(ringPushTtlSeconds("2026-12-15T10:00:45Z", now), 45);
  assert.equal(ringPushTtlSeconds("2026-12-15T10:00:01Z", now), 5, "clamped to at least 5s");
  assert.equal(ringPushTtlSeconds("2026-12-15T10:05:00Z", now), 60, "clamped to at most 60s");
  assert.equal(ringPushTtlSeconds(null, now), 45);
});

/** Minimal service-role stand-in for pushRingingCalls. */
function fakePushClient(options: {
  sessions?: Array<{
    id: string;
    admin_id: string;
    ring_reason: string | null;
    opening_message: string | null;
    started_at: string;
    ring_expires_at: string | null;
  }>;
  devices?: Array<{ id: string; token: string }>;
  prefs?: { event_calls_enabled: boolean } | null;
  existingEvents?: Array<{ session_id: string; event_type: string }>;
}) {
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const updates: Array<{ table: string; row: Record<string, unknown>; id: string }> = [];
  const rpcs: string[] = [];

  const client = {
    inserts,
    updates,
    rpcs,
    from(table: string) {
      const chain: Record<string, unknown> = {};
      const result =
        table === "nextvo_call_sessions"
          ? { data: options.sessions ?? [], error: null }
          : table === "nextvo_push_devices"
            ? { data: options.devices ?? [], error: null }
            : table === "nextvo_zenitsu_call_preferences"
              ? { data: options.prefs ?? null, error: null }
              : table === "nextvo_call_events"
                ? { data: options.existingEvents ?? [], error: null }
                : { data: [], error: null };

      const selectChain = {
        eq: () => selectChain,
        gt: () => selectChain,
        in: () => selectChain,
        order: () => selectChain,
        limit: () => Promise.resolve(result),
        maybeSingle: () => Promise.resolve(result),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
      };
      chain.select = () => selectChain;
      chain.insert = (row: Record<string, unknown>) => {
        inserts.push({ table, row });
        return Promise.resolve({ error: null });
      };
      chain.update = (row: Record<string, unknown>) => ({
        eq: (_column: string, id: string) => {
          updates.push({ table, row, id });
          return Promise.resolve({ error: null });
        },
      });
      return chain;
    },
    rpc(name: string) {
      rpcs.push(name);
      return Promise.resolve({ data: null, error: null });
    },
  };
  return client;
}

test("a ringing call is pushed once to the owner's active devices and recorded as an event", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const previous = { ...process.env };
  process.env.FIREBASE_PROJECT_ID = "nextvo-test";
  process.env.FIREBASE_CLIENT_EMAIL = "push-test@nextvo-test.iam.gserviceaccount.com";
  process.env.FIREBASE_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const realFetch = globalThis.fetch;
  let fcmCalls = 0;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("oauth2.googleapis.com")) {
      return new Response(JSON.stringify({ access_token: "access-xyz", expires_in: 3600 }), { status: 200 });
    }
    fcmCalls += 1;
    return new Response(JSON.stringify({ name: "messages/1" }), { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const client = fakePushClient({
      sessions: [
        {
          id: "call-1",
          admin_id: "admin-1",
          ring_reason: "Morning briefing",
          opening_message: "Good morning.",
          started_at: new Date().toISOString(),
          ring_expires_at: new Date(Date.now() + 45_000).toISOString(),
        },
      ],
      devices: [{ id: "dev-1", token: "device-token-1234567890" }],
      prefs: { event_calls_enabled: true },
    });

    const summary = await pushRingingCalls(client as never);
    assert.equal(summary.configured, true);
    assert.equal(summary.outcomes[0].status, "sent");
    assert.equal(summary.outcomes[0].sent, 1);
    assert.equal(fcmCalls, 1);
    assert.ok(
      client.inserts.some((entry) => entry.table === "nextvo_call_events" && entry.row.event_type === "push_sent"),
    );
  } finally {
    globalThis.fetch = realFetch;
    for (const key of ["FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    clearFcmTokenCache();
  }
});

test("a ringing call that was already pushed is not pushed again", async () => {
  const previous = { ...process.env };
  process.env.FIREBASE_PROJECT_ID = "nextvo-test";
  process.env.FIREBASE_CLIENT_EMAIL = "dup-test@nextvo-test.iam.gserviceaccount.com";
  process.env.FIREBASE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----";
  const client = fakePushClient({
    sessions: [
      {
        id: "call-2",
        admin_id: "admin-1",
        ring_reason: "Evening briefing",
        opening_message: "Good evening.",
        started_at: new Date().toISOString(),
        ring_expires_at: new Date(Date.now() + 45_000).toISOString(),
      },
    ],
    devices: [{ id: "dev-1", token: "device-token-1234567890" }],
    prefs: { event_calls_enabled: true },
    existingEvents: [{ session_id: "call-2", event_type: "push_sent" }],
  });

  try {
    const summary = await pushRingingCalls(client as never);
    assert.equal(summary.outcomes[0].status, "already_attempted");
    assert.equal(client.inserts.length, 0, "nothing new was written");
  } finally {
    for (const key of ["FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("no registered device, or incoming calls switched off, is recorded as a skip rather than a failure", async () => {
  const previous = { ...process.env };
  process.env.FIREBASE_PROJECT_ID = "nextvo-test";
  process.env.FIREBASE_CLIENT_EMAIL = "skip-test@nextvo-test.iam.gserviceaccount.com";
  process.env.FIREBASE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----";
  const session = {
    id: "call-3",
    admin_id: "admin-1",
    ring_reason: "Morning briefing",
    opening_message: null,
    started_at: new Date().toISOString(),
    ring_expires_at: new Date(Date.now() + 30_000).toISOString(),
  };
  try {
    const disabled = fakePushClient({
      sessions: [session],
      devices: [{ id: "d", token: "t".repeat(30) }],
      prefs: { event_calls_enabled: false },
    });
    const disabledSummary = await pushRingingCalls(disabled as never);
    assert.equal(disabledSummary.outcomes[0].status, "skipped");
    assert.equal(disabledSummary.outcomes[0].reason, "disabled");
    assert.ok(disabled.inserts.some((entry) => entry.row.event_type === "push_skipped"));

    const noDevice = fakePushClient({
      sessions: [{ ...session, id: "call-4" }],
      devices: [],
      prefs: { event_calls_enabled: true },
    });
    const noDeviceSummary = await pushRingingCalls(noDevice as never);
    assert.equal(noDeviceSummary.outcomes[0].reason, "no_device");
  } finally {
    for (const key of ["FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("a briefing ring is dispatched through the service-role RPC and reports each admin's outcome", async () => {
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcs.push({ name, args });
      return Promise.resolve({
        data: [{ outcome: "ringing", target_admin: "admin-1", call_id: "call-9", detail: null }],
        error: null,
      });
    },
  };
  const result = await dispatchBriefingCall("morning", "Good morning.", "Morning briefing", client as never);
  assert.equal(result.configured, true);
  assert.equal(result.outcomes[0].outcome, "ringing");
  assert.equal(result.outcomes[0].callId, "call-9");
  assert.equal(rpcs[0].name, "nextvo_dispatch_briefing_call");
  assert.equal(rpcs[0].args.p_kind, "morning");

  // No service client: nothing is claimed.
  const none = await dispatchBriefingCall("morning", "x", "y", null);
  assert.equal(none.configured, false);
  assert.deepEqual(none.outcomes, []);
});

// -------------------------------------------------------------------------------------
// Summary generation and storage
// -------------------------------------------------------------------------------------

test("the summary transcript is bounded and labelled by speaker", () => {
  const turns = Array.from({ length: 130 }, (_, index) => ({
    role: index % 2 === 0 ? "owner" : "zenitsu",
    content: `line ${index} ${"x".repeat(1500)}`,
  }));
  const transcript = transcriptForSummary(turns);
  const lines = transcript.split("\n");
  assert.ok(lines.length <= 120, "bounded by turn count");
  assert.ok(lines[0].startsWith("Owner: ") || lines[0].startsWith("Zenitsu: "));
  for (const line of lines) {
    assert.ok(line.length <= 1210, "each turn is bounded");
  }
});

test("the summary prompt carries the shared identity and integrity layers, and asks for JSON", () => {
  const messages = buildSummaryMessages({
    turns: [
      { role: "owner", content: "How did sales go?" },
      { role: "zenitsu", content: "Verified revenue was zero." },
    ],
    startedAt: "2026-12-15T09:00:00Z",
    endedAt: "2026-12-15T09:02:00Z",
    ringReason: "Morning briefing",
  });
  const system = messages[0].content;
  assert.match(system, /## Manner/, "same voice as every other surface");
  assert.match(system, /NEVER invent a number/, "same integrity rules");
  assert.match(system, /## This task: a call summary/);
  assert.match(messages[1].content, /Owner: How did sales go\?/);
  assert.match(messages[1].content, /Zenitsu: Verified revenue was zero\./);
});

test("a summary reply is parsed strictly; unusable output is rejected", () => {
  const parsed = parseSummaryReply(
    '{"summary":"Discussed stock.","follow_ups":["Reorder blenders","", 4, "Restock" ]}',
  );
  assert.ok(parsed);
  assert.equal(parsed?.summary, "Discussed stock.");
  assert.deepEqual(parsed?.followUps, ["Reorder blenders", "Restock"]);

  const fenced = parseSummaryReply('```json\n{"summary":"Fenced reply.","follow_ups":[]}\n```');
  assert.equal(fenced?.summary, "Fenced reply.");

  assert.equal(parseSummaryReply("no json here"), null);
  assert.equal(parseSummaryReply('{"follow_ups":["x"]}'), null, "a summary is required");
  assert.equal(parseSummaryReply('{"summary":"   "}'), null);

  const many = parseSummaryReply(
    JSON.stringify({ summary: "ok", follow_ups: Array.from({ length: 20 }, (_, i) => `item ${i}`) }),
  );
  assert.equal(many?.followUps.length, 5, "at most five follow-ups");
});

test("summary generation uses the analysis task through the gateway and never throws on failure", async () => {
  const healthy = {
    id: "nvidia" as const,
    keyEnv: "NVIDIA_API_KEY",
    call: async () => {
      return {
        ok: true as const,
        text: '{"summary":"A short recap.","follow_ups":["Check stock"]}',
        finishReason: "stop",
      };
    },
  };

  const ok = await generateCallSummary({
    turns: [
      { role: "owner", content: "hi" },
      { role: "zenitsu", content: "hello" },
    ],
    gateway: {
      env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
      adapters: { nvidia: healthy },
      sink: { record: () => undefined, countToday: () => 0 },
    },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.summary, "A short recap.");
    assert.deepEqual(ok.followUps, ["Check stock"]);
  }

  const empty = await generateCallSummary({ turns: [] });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.failure, "empty_transcript");

  const failing = {
    id: "nvidia" as const,
    keyEnv: "NVIDIA_API_KEY",
    call: async () => ({ ok: false as const, status: 503, message: "down", retryable: false }),
  };
  const unreachable = await generateCallSummary({
    turns: [{ role: "owner", content: "hi" }],
    gateway: {
      env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
      adapters: { nvidia: failing },
      sink: { record: () => undefined, countToday: () => 0 },
      retriesPerModel: 0,
      maxAttempts: 1,
    },
  });
  assert.equal(unreachable.ok, false);
  if (!unreachable.ok) assert.equal(unreachable.failure, "all_unavailable");
});

/** Fake signed-in Supabase client for ensureCallSummary: detail RPC + save RPC. */
function fakeSummaryClient(options: { detail: unknown; existingSaveError?: string }) {
  const saved: Array<Record<string, unknown>> = [];
  return {
    saved,
    rpc(name: string, args: Record<string, unknown>) {
      if (name === "nextvo_call_detail") return Promise.resolve({ data: options.detail, error: null });
      if (name === "nextvo_call_summary_save") {
        saved.push(args);
        if (options.existingSaveError)
          return Promise.resolve({ data: null, error: { message: options.existingSaveError } });
        return Promise.resolve({
          data: {
            id: "sum-1",
            summary: args.p_summary,
            follow_ups: args.p_follow_ups,
            provider: args.p_provider,
            model: args.p_model,
            created_at: "2026-12-15T10:00:00Z",
          },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
    },
    from: () => ({}),
  };
}

test("ensureCallSummary returns an existing summary without calling a provider, and refuses a live call", async () => {
  const withSummary = fakeSummaryClient({
    detail: {
      session: { id: "c1", ended_at: "2026-12-15T10:00:00Z", started_at: "2026-12-15T09:59:00Z", ring_reason: null },
      turns: [{ role: "owner", content: "hi" }],
      summary: { id: "s1", summary: "Already done.", follow_ups: [] },
    },
  });
  const existing = await ensureCallSummary(withSummary as never, "c1");
  assert.equal(existing.status, "existing");
  assert.equal(withSummary.saved.length, 0);

  const live = fakeSummaryClient({
    detail: {
      session: { id: "c2", ended_at: null, started_at: "2026-12-15T09:59:00Z", ring_reason: null },
      turns: [{ role: "owner", content: "hi" }],
      summary: null,
    },
  });
  const liveResult = await ensureCallSummary(live as never, "c2");
  assert.equal(liveResult.status, "skipped");
  assert.match(liveResult.status === "skipped" ? liveResult.message : "", /still in progress/);
  assert.equal(live.saved.length, 0);

  const empty = fakeSummaryClient({
    detail: {
      session: { id: "c3", ended_at: "2026-12-15T10:00:00Z", started_at: "2026-12-15T09:59:00Z", ring_reason: null },
      turns: [],
      summary: null,
    },
  });
  const emptyResult = await ensureCallSummary(empty as never, "c3");
  assert.equal(emptyResult.status, "skipped");
  assert.match(emptyResult.status === "skipped" ? emptyResult.message : "", /before anything was said/);
});

test("ensureCallSummary generates, saves and reports a failed save honestly", async () => {
  const adapter = {
    id: "nvidia" as const,
    keyEnv: "NVIDIA_API_KEY",
    call: async () => ({
      ok: true as const,
      text: '{"summary":"Recap from model.","follow_ups":["One thing"]}',
      finishReason: "stop",
    }),
  };
  const gateway = {
    env: { NVIDIA_API_KEY: "k" } as unknown as NodeJS.ProcessEnv,
    adapters: { nvidia: adapter },
    sink: { record: () => undefined, countToday: () => 0 },
  };
  const detail = {
    session: { id: "c4", ended_at: "2026-12-15T10:00:00Z", started_at: "2026-12-15T09:59:00Z", ring_reason: null },
    turns: [
      { role: "owner", content: "How is stock?" },
      { role: "zenitsu", content: "Two products are low." },
    ],
    summary: null,
  };

  const client = fakeSummaryClient({ detail });
  const created = await ensureCallSummary(client as never, "c4", { gateway });
  assert.equal(created.status, "created");
  assert.equal(client.saved.length, 1);
  assert.equal(client.saved[0].p_summary, "Recap from model.");
  assert.deepEqual(client.saved[0].p_follow_ups, ["One thing"]);

  const failingSave = fakeSummaryClient({ detail, existingSaveError: "permission denied" });
  const failed = await ensureCallSummary(failingSave as never, "c4", { gateway, logger: { error: () => undefined } });
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") assert.equal(failed.failure, "save_failed");
});

// -------------------------------------------------------------------------------------
// Briefing schedule
// -------------------------------------------------------------------------------------

test("the next briefing is the next of 07:00 and 20:00 Lagos time (UTC+1, no DST)", () => {
  assert.equal(BRIEFING_HOURS_LAGOS.morning, 7);
  assert.equal(BRIEFING_HOURS_LAGOS.evening, 20);
  // 05:30 UTC = 06:30 Lagos → morning at 07:00 Lagos = 06:00 UTC the same day.
  const early = nextLagosHour(new Date("2026-12-15T05:30:00Z"), 7);
  assert.equal(early.toISOString(), "2026-12-15T06:00:00.000Z");
  // 19:30 UTC = 20:30 Lagos → evening already passed, so tomorrow's 20:00 Lagos.
  const late = nextLagosHour(new Date("2026-12-15T19:30:00Z"), 20);
  assert.equal(late.toISOString(), "2026-12-16T19:00:00.000Z");
});

test("nextBriefing skips a disabled briefing and reports both disabled honestly", () => {
  const now = new Date("2026-12-15T05:30:00Z"); // 06:30 Lagos
  const both = nextBriefing(now, [
    { kind: "morning_briefing", enabled: true },
    { kind: "evening_briefing", enabled: true },
  ]);
  assert.equal(both.enabled, true);
  assert.equal(both.kind, "morning");
  assert.equal(both.at, "2026-12-15T06:00:00.000Z");

  const eveningOnly = nextBriefing(now, [
    { kind: "morning_briefing", enabled: false },
    { kind: "evening_briefing", enabled: true },
  ]);
  assert.equal(eveningOnly.enabled, true);
  assert.equal(eveningOnly.kind, "evening");
  assert.equal(eveningOnly.at, "2026-12-15T19:00:00.000Z");
  assert.deepEqual(eveningOnly.disabled, ["morning"]);

  const none = nextBriefing(now, [
    { kind: "morning_briefing", enabled: false },
    { kind: "evening_briefing", enabled: false },
  ]);
  assert.equal(none.enabled, false);
  assert.equal(none.at, null);
  assert.deepEqual(none.disabled, ["morning", "evening"]);
});

// -------------------------------------------------------------------------------------
// The modification to existing routes stays minimal and additive
// -------------------------------------------------------------------------------------

test("existing dispatch and cron routes still guard themselves and now push rings", () => {
  const dispatch = read("src/app/api/zenitsu/call/dispatch/route.ts");
  assert.match(dispatch, /requireAdmin\(\)/);
  assert.match(dispatch, /pushRingingCalls\(\)/);
  assert.ok(!/request\.json|body\./.test(dispatch), "the dispatch route still takes no input from the caller");

  const cron = read("src/app/api/cron/event-calls/route.ts");
  assert.match(cron, /CRON_SECRET/);
  assert.match(cron, /503/);
  assert.match(cron, /401/);
  assert.match(cron, /pushRingingCalls\(\)/);

  const briefing = read("src/app/api/cron/briefing/route.ts");
  assert.match(briefing, /CRON_SECRET is not configured/);
  assert.match(briefing, /dispatchBriefingCall/);
  // The ring happens only after the gate allowed the briefing.
  assert.ok(briefing.indexOf("checkNotificationGate") < briefing.indexOf("dispatchBriefingCall("));
});

test("the mobile dispatch trigger reuses the web route's order and keeps the same guarantees", () => {
  const source = codeOnly(read("src/app/api/mobile/calls/dispatch/route.ts"));
  assert.match(source, /requireMobileAdmin\(/);
  assert.match(source, /recoverStaleWork\(\)/);
  assert.ok(
    source.indexOf("recoverStaleWork()") < source.indexOf("dispatchPendingEventCalls()"),
    "recovery runs first",
  );
  assert.ok(!/request\.json|await request\.text/.test(source), "it takes no input from the caller");
  assert.ok(!/nextvo_dispatch_event_call/.test(source), "dispatch logic stays in the library, not in the route");
  assert.match(source, /pushRingingCalls\(\)/);
});

test("mobile chat reuses the web chat engine and its permissions, with bearer auth instead of a cookie", () => {
  const source = codeOnly(read("src/app/api/mobile/chat/route.ts"));
  assert.match(source, /requireMobileAdmin\(/);
  assert.match(source, /converse\(/);
  assert.match(source, /loadRecentTurns\(/);
  assert.match(source, /loadMemories\(/);
  assert.match(source, /memoryPromptBlock\(/);
  assert.match(source, /supabaseSink\(/);
  assert.ok(!/nextvo_zenitsu_decide_approval/.test(source), "chat cannot decide an approval");
  assert.ok(
    !/allow_all|CHAT_TOOLS\s*=\s*new/.test(source),
    "chat uses the engine's own permission set, not a local one",
  );
  // No history from the request body: history comes from Postgres only.
  assert.ok(!/history:\s*z\./.test(source), "the request body has no history field");
  // Budget exhausted maps to 429 so the app can show a final message rather than retry.
  assert.match(source, /budget_exhausted".*429|429.*budget_exhausted/);
});

test("mobile approvals only decide pending requests, and only with the owner's own token", () => {
  const list = codeOnly(read("src/app/api/mobile/approvals/route.ts"));
  assert.match(list, /requireMobileAdmin\(/);
  assert.match(list, /nextvo_zenitsu_approvals/);
  assert.ok(!/decide_approval/.test(list), "listing never decides");

  const decide = codeOnly(read("src/app/api/mobile/approvals/[id]/decide/route.ts"));
  assert.match(decide, /requireMobileAdmin\(/);
  assert.match(decide, /nextvo_zenitsu_decide_approval/);
  assert.match(decide, /p_approve:/);
  assert.match(decide, /isCallId\(id\)/);
  assert.ok(
    !/getSupabaseAdminClient|SERVICE_ROLE/.test(decide),
    "a decision runs on the owner's own session, never the service role",
  );
  assert.ok(
    decide.indexOf("status") < decide.indexOf("nextvo_zenitsu_decide_approval"),
    "the row is re-read before deciding",
  );
  assert.match(decide, /409/);
});

test("mobile conversations and speak keep the same ownership and caps as the web routes", () => {
  const list = codeOnly(read("src/app/api/mobile/conversations/route.ts"));
  assert.match(list, /requireMobileAdmin\(/);
  assert.match(list, /listConversations\(/);
  assert.match(list, /readListQuery\(/);

  const detail = codeOnly(read("src/app/api/mobile/conversations/[id]/route.ts"));
  assert.match(detail, /requireMobileAdmin\(/);
  assert.match(detail, /loadConversationPage\(/);
  assert.match(detail, /isUuid\(id\)/);

  const speakRoute = codeOnly(read("src/app/api/mobile/speak/route.ts"));
  assert.match(speakRoute, /requireMobileAdmin\(/);
  assert.match(speakRoute, /MAX_TTS_CHARS/);
  assert.match(speakRoute, /speak\(/);
  assert.match(speakRoute, /audioBase64/);
  assert.ok(!/readFileSync|fs\./.test(speakRoute), "no file reads");
});

test("the middleware lets bearer-authenticated mobile routes through without a cookie round-trip", () => {
  const source = read("src/middleware.ts");
  assert.match(source, /pathname\.startsWith\("\/api\/mobile\/"\)/);
  // The bypass is for /api/mobile only; admin pages remain protected by the cookie rule.
  assert.match(source, /PROTECTED_PATHS/);
});
