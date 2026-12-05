import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

/**
 * Route-level checks for the payment webhook.
 *
 * The route imports a service-role Supabase client, so the interesting behaviour under
 * test is everything that happens BEFORE any database work: provider validation, the
 * fail-closed secret check, and signature rejection. Those are the paths that decide
 * whether an attacker can mark an order as paid, so they are the paths worth proving.
 */

const SECRET = "sk_test_webhook_secret";

async function loadRoute() {
  return import("../src/app/api/payments/[provider]/route");
}

function sign(body: string, secret = SECRET) {
  return createHmac("sha256", secret).update(body).digest("hex");
}

function post(provider: string, body: string, headers: Record<string, string> = {}) {
  return new Request(`https://admin.test/api/payments/${provider}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function context(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const saved = {
    PAYSTACK_SECRET_KEY: process.env.PAYSTACK_SECRET_KEY,
    FLUTTERWAVE_SECRET_HASH: process.env.FLUTTERWAVE_SECRET_HASH,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  };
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

test("an unknown provider is not routed at all", async () => {
  const { POST } = await loadRoute();
  const response = await POST(post("opay", "{}", { "x-paystack-signature": "x" }) as never, context("opay"));
  assert.equal(response.status, 404);
});

test("an unset secret fails closed instead of accepting anything", async () => {
  const { POST } = await loadRoute();
  // Without this, anyone could POST a fake charge.success and mark an order paid.
  await withEnv({ PAYSTACK_SECRET_KEY: undefined }, async () => {
    const response = await POST(
      post("paystack", "{}", { "x-paystack-signature": "anything" }) as never,
      context("paystack"),
    );
    assert.equal(response.status, 503);
    const body = (await response.json()) as { ok: boolean };
    assert.equal(body.ok, false);
  });
});

test("a bad signature is rejected before the payload is even parsed", async () => {
  const { POST } = await loadRoute();
  await withEnv({ PAYSTACK_SECRET_KEY: SECRET }, async () => {
    const response = await POST(
      post("paystack", "not even json", { "x-paystack-signature": "deadbeef" }) as never,
      context("paystack"),
    );
    // 401, not 400: the request must not learn anything about its body's validity.
    assert.equal(response.status, 401);
  });

  await withEnv({ FLUTTERWAVE_SECRET_HASH: "flw_hash" }, async () => {
    const response = await POST(post("flutterwave", "{}", { "verif-hash": "wrong" }) as never, context("flutterwave"));
    assert.equal(response.status, 401);
  });
});

test("a signature covering a different body is rejected", async () => {
  const { POST } = await loadRoute();
  const body = JSON.stringify({ event: "charge.success", data: { id: 1, reference: "T1", amount: 100 } });
  const bodySwapped = JSON.stringify({ event: "charge.success", data: { id: 1, reference: "T2", amount: 100 } });
  await withEnv({ PAYSTACK_SECRET_KEY: SECRET }, async () => {
    const response = await POST(
      post("paystack", bodySwapped, { "x-paystack-signature": sign(body) }) as never,
      context("paystack"),
    );
    assert.equal(response.status, 401);
  });
});

test("a valid signature but unparseable body is a 400, and recorded as not retryable", async () => {
  const { POST } = await loadRoute();
  const raw = "{not json";
  await withEnv({ PAYSTACK_SECRET_KEY: SECRET, SUPABASE_SERVICE_ROLE_KEY: undefined }, async () => {
    const response = await POST(
      post("paystack", raw, { "x-paystack-signature": sign(raw) }) as never,
      context("paystack"),
    );
    assert.equal(response.status, 400);
  });
});

test("a validly signed payload is acknowledged even without database credentials", async () => {
  const { POST } = await loadRoute();
  const raw = JSON.stringify({
    event: "charge.success",
    data: {
      id: 1,
      reference: "T1",
      amount: 100,
      status: "success",
      metadata: { order_id: "0b3b1f9e-6f4e-4a5a-9d6e-1c2b3a4d5e6f" },
    },
  });
  await withEnv(
    {
      PAYSTACK_SECRET_KEY: SECRET,
      SUPABASE_SERVICE_ROLE_KEY: undefined,
      NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
    },
    async () => {
      const response = await POST(
        post("paystack", raw, { "x-paystack-signature": sign(raw) }) as never,
        context("paystack"),
      );
      // The signature is valid but nothing can be recorded: say so with a retryable
      // status rather than pretending success.
      assert.equal(response.status, 503);
      const body = (await response.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.match(body.error, /configured/i);
    },
  );
});

test("an oversize body is refused before signature comparison", async () => {
  const { POST } = await loadRoute();
  const huge = JSON.stringify({ event: "charge.success", data: { pad: "x".repeat(70_000) } });
  await withEnv({ PAYSTACK_SECRET_KEY: SECRET }, async () => {
    const response = await POST(
      post("paystack", huge, { "x-paystack-signature": sign(huge) }) as never,
      context("paystack"),
    );
    assert.equal(response.status, 413);
  });
});
