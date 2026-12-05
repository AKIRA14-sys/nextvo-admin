import assert from "node:assert/strict";
import test from "node:test";

/**
 * The low-stock digest is a public HTTP endpoint that can send WhatsApp messages, so the
 * authorization check is the most important thing to prove: without a configured secret it
 * must refuse to run rather than run open.
 */

async function loadRoute() {
  return import("../src/app/api/cron/low-stock/route");
}

const digest = () => import("../src/lib/server/stock-digest");

function request(headers: Record<string, string> = {}) {
  return new Request("https://admin.test/api/cron/low-stock", { method: "GET", headers });
}

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const keys = ["CRON_SECRET", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_STORE_NAME"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test("buildDigestMessage stays short but names the worst offenders first", async () => {
  const { buildDigestMessage } = await digest();
  const rows = [
    { id: "1", name: "Wireless Earbuds", stock_quantity: 0 },
    { id: "2", name: "Phone Case", stock_quantity: 2 },
    { id: "3", name: "Screen Protector", stock_quantity: 4 },
  ];
  const message = buildDigestMessage(rows, 5, "NEXTVO");
  assert.match(message, /^NEXTVO: 3 products at or below 5 in stock\./);
  assert.match(message, /• Wireless Earbuds: 0/);
  // WhatsApp rejects long bodies; 15 lines plus a header is the budget.
  assert.equal(message.split("\n").length, 4);
});

test("a long list is truncated rather than turned into a wall of text", async () => {
  const { buildDigestMessage } = await digest();
  const rows = Array.from({ length: 40 }, (_, index) => ({
    id: String(index),
    name: `Item ${index}`,
    stock_quantity: 1,
  }));
  const message = buildDigestMessage(rows, 5, "NEXTVO");
  assert.match(message, /40 products/);
  assert.match(message, /…and 25 more in Inventory\./);
  assert.equal(message.split("\n").length, 17);
});

test("an empty catalogue says so instead of sending a blank message", async () => {
  const { buildDigestMessage } = await digest();
  assert.match(buildDigestMessage([], 5, "NEXTVO"), /no products are at or below 5 in stock/);
});

test("without CRON_SECRET the route refuses to run unauthenticated", async () => {
  const { GET } = await loadRoute();
  await withEnv({ CRON_SECRET: undefined }, async () => {
    const response = await GET(request() as never);
    assert.equal(response.status, 503);
  });
});

test("a missing or wrong bearer token is unauthorized", async () => {
  const { GET } = await loadRoute();
  await withEnv({ CRON_SECRET: "s3cret" }, async () => {
    assert.equal((await GET(request() as never)).status, 401);
    assert.equal((await GET(request({ authorization: "Bearer nope" }) as never)).status, 401);
    assert.equal((await GET(request({ authorization: "s3cret" }) as never)).status, 401);
  });
});

test("the right token still needs the service-role key to read stock", async () => {
  const { GET } = await loadRoute();
  await withEnv({ CRON_SECRET: "s3cret", SUPABASE_SERVICE_ROLE_KEY: undefined }, async () => {
    const response = await GET(request({ authorization: "Bearer s3cret" }) as never);
    assert.equal(response.status, 503);
  });
});
