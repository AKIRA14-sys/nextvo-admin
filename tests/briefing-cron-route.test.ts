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

test("the cron runs daily at the fixed times and gates each run on the shared delivery rule", () => {
  const route = readFileSync("src/app/api/cron/briefing/route.ts", "utf8");
  assert.ok(route.includes("isBriefingDue("), "every run passes through the due gate");
  assert.ok(
    route.indexOf("isBriefingDue(") < route.indexOf("generateBriefing({"),
    "the gate runs BEFORE anything is generated or spent",
  );
  assert.ok(route.includes('"disabled"'), "a disabled briefing reports itself and spends nothing");
  assert.ok(route.includes("nextvo_notification_rules"), "the owner's switch is the shared delivery rule");
  assert.ok(
    route.indexOf("nextvo_notification_rules") < route.indexOf("generateBriefing({"),
    "the switch is read BEFORE anything is generated",
  );
  assert.ok(route.includes('searchParams.get("force")'), "a manual catch-up escape hatch exists");

  const vercel = JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: { path: string; schedule: string }[] };
  const briefings = vercel.crons.filter((cron) => cron.path.includes("/api/cron/briefing"));
  assert.equal(briefings.length, 2, "both briefings are scheduled");
  const schedules = new Map(briefings.map((cron) => [cron.path, cron.schedule]));
  assert.equal(
    schedules.get("/api/cron/briefing?kind=morning"),
    "0 6 * * *",
    "morning fires daily at 06:00 UTC = 07:00 Lagos",
  );
  assert.equal(
    schedules.get("/api/cron/briefing?kind=evening"),
    "0 19 * * *",
    "evening fires daily at 19:00 UTC = 20:00 Lagos",
  );
  for (const cron of briefings) {
    assert.match(cron.path, /kind=(morning|evening)/, "each run still names its kind");
  }
});
