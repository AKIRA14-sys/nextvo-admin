import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NextRequest } from "next/server";

/**
 * The briefing cron spends AI budget and sends WhatsApp messages, so its auth is the
 * thing worth testing: an unset secret must refuse to run, and a bad `kind` must not
 * guess and send the wrong briefing (or the same one twice).
 */

function get(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://admin.test${url}`, { method: "GET", headers });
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

test("an unset CRON_SECRET refuses to run rather than running open", async () => {
  await withEnv({ CRON_SECRET: undefined }, async () => {
    const { GET } = await import("../src/app/api/cron/briefing/route");
    const response = await GET(get("/api/cron/briefing?kind=morning"));
    assert.equal(response.status, 503);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /refusing to run unauthenticated/);
  });
});

test("a wrong bearer token is rejected", async () => {
  await withEnv({ CRON_SECRET: "right-secret" }, async () => {
    const { GET } = await import("../src/app/api/cron/briefing/route");
    const response = await GET(get("/api/cron/briefing?kind=morning", { authorization: "Bearer wrong-secret" }));
    assert.equal(response.status, 401);
  });
});

test("a missing kind is refused instead of guessed", async () => {
  await withEnv({ CRON_SECRET: "s" }, async () => {
    const { GET } = await import("../src/app/api/cron/briefing/route");
    const response = await GET(get("/api/cron/briefing", { authorization: "Bearer s" }));
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /kind=morning/);
  });
});

test("an unknown kind is refused", async () => {
  await withEnv({ CRON_SECRET: "s" }, async () => {
    const { GET } = await import("../src/app/api/cron/briefing/route");
    const response = await GET(get("/api/cron/briefing?kind=midday", { authorization: "Bearer s" }));
    assert.equal(response.status, 400);
  });
});

test("with no provider configured the route says so instead of calling out", async () => {
  await withEnv(
    {
      CRON_SECRET: "s",
      NVIDIA_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      OPENROUTER_API_KEY: undefined,
    },
    async () => {
      const { GET } = await import("../src/app/api/cron/briefing/route");
      const response = await GET(get("/api/cron/briefing?kind=evening", { authorization: "Bearer s" }));
      assert.equal(response.status, 503);
      const body = (await response.json()) as { error: string };
      assert.match(body.error, /No AI provider/);
    },
  );
});

test("the cron fires hourly and the route gates each tick on the owner's configured hour", () => {
  const route = readFileSync("src/app/api/cron/briefing/route.ts", "utf8");
  assert.ok(route.includes("isBriefingDue("), "every tick passes through the due gate");
  assert.ok(
    route.indexOf("isBriefingDue(") < route.indexOf("generateBriefing({"),
    "the gate runs BEFORE anything is generated or spent",
  );
  assert.ok(route.includes('"not_due"'), "an out-of-hour tick reports itself and spends nothing");
  assert.ok(route.includes("loadZenitsuSettings("), "the owner's hours are read from settings");
  assert.ok(route.includes('searchParams.get("force")'), "a manual catch-up escape hatch exists");
  assert.ok(route.includes("briefingMorningHour"), "the morning hour is consulted");

  const vercel = JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: { path: string; schedule: string }[] };
  const briefings = vercel.crons.filter((cron) => cron.path.includes("/api/cron/briefing"));
  assert.equal(briefings.length, 2, "both briefings are scheduled");
  for (const cron of briefings) {
    assert.equal(cron.schedule, "0 * * * *", `${cron.path} fires hourly, not at a fixed UTC hour`);
    assert.match(cron.path, /kind=(morning|evening)/, "each tick still names its kind");
  }
});
