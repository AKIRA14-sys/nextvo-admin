import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

/**
 * `src/lib/supabase/config.ts` reads the environment once, at import time, so these have
 * to be set before anything imports it. Each test file runs in its own process, so this
 * does not leak into other suites.
 */
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://project.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";

/**
 * Route-level checks for Zenitsu's chat endpoint.
 *
 * Only the paths that decide whether anything happens at all are worth testing here,
 * because everything past the auth guard needs a live Supabase session. Those paths are
 * exactly the ones that must fail closed:
 *
 * - no Supabase configured
 * - no admin session
 * - no AI provider key
 *
 * In every case the answer has to be a readable sentence, not a stack trace, and the
 * deployment has to be told which variable is missing.
 */

function post(body: unknown = { message: "How did today go?" }) {
  return new NextRequest("https://admin.test/api/zenitsu/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const NO_PROVIDERS = {
  NVIDIA_API_KEY: undefined,
  GEMINI_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
};

test("a deployment with no provider key refuses before reading the body", async () => {
  // Supabase is configured for this file, so the first failing guard is the provider one.
  await withEnv(NO_PROVIDERS, async () => {
    const { POST } = await import("../src/app/api/zenitsu/chat/route");
    const response = await POST(post());
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /Zenitsu is not configured/);
  });
});

test("a deployment with no provider key names the variable to add", async () => {
  await withEnv(NO_PROVIDERS, async () => {
    const { POST } = await import("../src/app/api/zenitsu/chat/route");
    const response = await POST(post());
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /Zenitsu is not configured/);
    assert.match(body.error, /NVIDIA_API_KEY/);
    // It must say what to do next, otherwise the owner is stuck.
    assert.match(body.error, /redeploy/);
  });
});

/*
 * Two paths are deliberately not exercised here, because both run after the Supabase
 * server client is constructed, which reads `cookies()` and needs a live Next request
 * scope that `node --test` does not provide:
 *
 * - the admin-session guard: three lines reusing `isAuthorizedAdmin`, the same guard the
 *   rest of the admin uses
 * - body validation: `readBoundedJson` is shared with the drafting route, which tests it
 *
 * Claiming coverage here would be a lie; documenting the gap is not.
 */

test("responses are never cached, because they contain business figures", async () => {
  await withEnv(NO_PROVIDERS, async () => {
    const { POST } = await import("../src/app/api/zenitsu/chat/route");
    const response = await POST(post());
    assert.match(String(response.headers.get("cache-control")), /no-store/);
    assert.ok(response.headers.get("x-request-id"));
  });
});
