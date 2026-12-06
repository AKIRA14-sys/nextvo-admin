import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

/**
 * Route-level checks for AI drafting.
 *
 * The route imports the browser-independent Supabase server client, so the paths worth
 * proving here are the ones that decide whether anything reaches the provider at all:
 * an unconfigured deployment must fail closed, and a missing key must produce a
 * readable message instead of a stack trace. The model contract itself is covered in
 * `ai-product-draft.test.ts`, which needs no HTTP at all.
 */

function post(body: unknown) {
  return new NextRequest("https://admin.test/api/products/ai-draft", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_BODY = {
  title: "KETECH 2.5L Blender",
  brand: "KETECH",
  description: "Do not run at maximum power for more than 3 minutes.",
  specifications: { SKU: "KE944HA76UWXYNAFAMZ" },
  category_slug: "kitchen-appliances",
  subcategory_slug: "blenders",
  fields: [{ key: "power", label: "Power", type: "measurement", units: ["W"] }],
};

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

test("without Supabase configured the route refuses rather than calling a provider", async () => {
  await withEnv({ NEXT_PUBLIC_SUPABASE_URL: undefined, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: undefined }, async () => {
    const { POST } = await import("../src/app/api/products/ai-draft/route");
    const response = await POST(post(VALID_BODY));
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /Supabase is not configured/);
  });
});
