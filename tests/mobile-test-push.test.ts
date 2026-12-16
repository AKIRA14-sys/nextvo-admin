import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { sendDataMessage } from "../src/lib/server/mobile/fcm";
import { sendTestPushToOwnDevices, TEST_PUSH_BODY, TEST_PUSH_TITLE } from "../src/lib/server/mobile/test-push";

/**
 * The FCM test-notification path: what it sends, to whom, and what it refuses.
 *
 * The helper takes its Supabase client and transport as arguments, so these tests
 * execute the real decision code — configuration, device scoping, payload, result
 * mapping — without a network, a database or a Firebase credential. The route itself is
 * checked as source: it must guard with the bearer check and must not read a body,
 * because "never accept an arbitrary token" is a property of what the handler does with
 * the request, not of the helper.
 */

const ROUTE = "src/app/api/mobile/devices/test-push/route.ts";
const HELPER = "src/lib/server/mobile/test-push.ts";

const read = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");

const TOKEN_A = "test-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "test-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const CONFIG = {
  projectId: "zenitsu-ai",
  clientEmail: "firebase@zenitsu-ai.iam.gserviceaccount.com",
  privateKey: "-----BEGIN PRIVATE KEY-----\nstub\n-----END PRIVATE KEY-----\n",
};

type SendFn = typeof sendDataMessage;
type SendResults = Awaited<ReturnType<SendFn>>["results"];

/** A Supabase client stand-in that serves fixed rows from nextvo_push_devices. */
function fakeSupabase(rows: Array<{ id: string; token: string }>, error: { code?: string } | null = null) {
  const calls: string[] = [];
  const client = {
    from(table: string) {
      calls.push(table);
      const chain = {
        select: () => chain,
        eq: (...args: unknown[]) => {
          calls.push(`eq:${String(args[0])}=${String(args[1])}`);
          return chain;
        },
        order: () => chain,
        limit: () => Promise.resolve({ data: error ? null : rows, error }),
      };
      return chain;
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

function sendReturning(results: SendResults) {
  const seen: Array<{ tokens: string[]; data: Record<string, string> }> = [];
  const send: SendFn = async (tokens, data) => {
    seen.push({ tokens: [...tokens], data: { ...data } });
    return { configured: true, results };
  };
  return { send, seen };
}

test("a registered device receives the fixed test payload", async () => {
  const { client, calls } = fakeSupabase([{ id: "device-1", token: TOKEN_A }]);
  const { send, seen } = sendReturning([{ index: 0, status: "sent" }]);

  const outcome = await sendTestPushToOwnDevices(client, { config: CONFIG, send });

  assert.equal(outcome.status, 200);
  assert.deepEqual(outcome.body, { ok: true, sent: 1, devices: 1, invalidTokens: 0, failed: 0 });
  assert.ok(calls.includes("nextvo_push_devices"), "the device list is read from the shared table");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].tokens, [TOKEN_A], "exactly the caller's own token");
  assert.equal(seen[0].data.type, "test");
  assert.equal(seen[0].data.title, TEST_PUSH_TITLE);
  assert.equal(seen[0].data.message, TEST_PUSH_BODY);
});

test("missing FCM configuration answers 503 before touching the database", async () => {
  const { client, calls } = fakeSupabase([{ id: "device-1", token: TOKEN_A }]);
  let sendCalled = false;
  const send: SendFn = async () => {
    sendCalled = true;
    return { configured: false, results: [] };
  };

  const outcome = await sendTestPushToOwnDevices(client, { config: null, send });

  assert.equal(outcome.status, 503);
  assert.equal(outcome.body.error, "FCM is not configured on the server.");
  assert.equal(sendCalled, false, "FCM is never called without configuration");
  assert.equal(calls.length, 0, "the database is not touched either");
});

test("no active device answers 409 and never calls FCM", async () => {
  const { client } = fakeSupabase([]);
  let sendCalled = false;
  const send: SendFn = async () => {
    sendCalled = true;
    return { configured: true, results: [] };
  };

  const outcome = await sendTestPushToOwnDevices(client, { config: CONFIG, send });

  assert.equal(outcome.status, 409);
  assert.match(String(outcome.body.error), /No active device is registered/);
  assert.equal(sendCalled, false);
});

test("a device list failure answers 500 without sending anything", async () => {
  const { client } = fakeSupabase([], { code: "42501" });
  let sendCalled = false;
  const send: SendFn = async () => {
    sendCalled = true;
    return { configured: true, results: [] };
  };

  const outcome = await sendTestPushToOwnDevices(client, { config: CONFIG, send });

  assert.equal(outcome.status, 500);
  assert.equal(sendCalled, false);
});

test("a Firebase delivery failure answers 502 with a token-free detail", async () => {
  const { client } = fakeSupabase([{ id: "device-1", token: TOKEN_A }]);
  const { send } = sendReturning([{ index: 0, status: "failed", detail: "FCM rejected the message (HTTP 500)." }]);

  const outcome = await sendTestPushToOwnDevices(client, { config: CONFIG, send });

  assert.equal(outcome.status, 502);
  assert.equal(outcome.body.ok, false);
  assert.equal(outcome.body.failed, 1);
  assert.match(String(outcome.body.detail), /FCM rejected the message/);
  const serialized = JSON.stringify(outcome.body);
  assert.ok(!serialized.includes(TOKEN_A), "the token never appears in a response");
  assert.ok(!serialized.includes(CONFIG.privateKey), "nor the private key");
  assert.ok(!serialized.includes(CONFIG.clientEmail), "nor the service-account email");
});

test("an invalid token is reported and left alone — no device is disabled here", async () => {
  const { client } = fakeSupabase([
    { id: "device-1", token: TOKEN_A },
    { id: "device-2", token: TOKEN_B },
  ]);
  const { send, seen } = sendReturning([
    { index: 0, status: "sent" },
    { index: 1, status: "invalid_token", detail: "FCM reports the registration token is no longer valid." },
  ]);

  const outcome = await sendTestPushToOwnDevices(client, { config: CONFIG, send });

  assert.equal(outcome.status, 200, "one live device is enough for the test to pass");
  assert.deepEqual(outcome.body, { ok: true, sent: 1, devices: 2, invalidTokens: 1, failed: 0 });
  assert.deepEqual(seen[0].tokens, [TOKEN_A, TOKEN_B], "each of the caller's own tokens is tried once; nothing else");
});

test("an invalid token with no live device answers 502, not a silent success", async () => {
  const { client } = fakeSupabase([{ id: "device-1", token: TOKEN_A }]);
  const { send } = sendReturning([
    { index: 0, status: "invalid_token", detail: "FCM reports the registration token is no longer valid." },
  ]);

  const outcome = await sendTestPushToOwnDevices(client, { config: CONFIG, send });

  assert.equal(outcome.status, 502);
  assert.equal(outcome.body.ok, false);
  assert.equal(outcome.body.invalidTokens, 1);
  assert.match(String(outcome.body.detail), /registration token is no longer valid/);
});

test("the route guards with the bearer check before doing anything", () => {
  const source = read(ROUTE);
  const guardAt = source.indexOf("requireMobileAdmin(request)");
  const workAt = source.indexOf("sendTestPushToOwnDevices(");
  assert.ok(guardAt >= 0, "the route authenticates the caller");
  assert.ok(workAt > guardAt, "and only then sends anything");
  assert.ok(!/requireAdmin\(/.test(source), "never the cookie guard");
});

test("the route never reads a request body, so no client token can be the target", () => {
  const source = read(ROUTE);
  assert.ok(!/readBoundedJson|request\.(json|text|formData|clone)\(/.test(source), "the body is never parsed");
  assert.ok(!/bodySchema|z\.object/.test(source), "there is nothing to validate because nothing is accepted");
  const helper = read(HELPER);
  assert.ok(!/p_token|body\.(token|device)/.test(helper), "and the helper never takes a token as input");
});

test("a test push cannot create calls, drain the outbox, or reach the service role", () => {
  for (const relative of [ROUTE, HELPER]) {
    const source = read(relative);
    assert.ok(
      !/from "@\/lib\/server\/mobile\/calls"|from "@\/lib\/server\/zenitsu\/event-calls"/.test(source),
      `${relative} must not import the calling flow`,
    );
    assert.ok(
      !/nextvo_call_sessions|nextvo_call_events|runZenitsuTurn|dispatchPendingEventCalls/.test(source),
      `${relative} must not touch call rows or the outbox`,
    );
    assert.ok(
      !/getSupabaseAdminClient|SERVICE_ROLE|service_role/.test(source),
      `${relative} must not build a service-role client`,
    );
  }
});
