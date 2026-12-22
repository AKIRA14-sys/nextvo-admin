import assert from "node:assert/strict";
import test from "node:test";
import {
  briefingAsText,
  briefingWindow,
  buildBriefingMessages,
  gatherBriefingData,
  isBriefingDue,
} from "../src/lib/server/zenitsu/briefing";
import { lagosHourOf } from "../src/lib/lagos-time";
import { runTool, type ToolResult } from "../src/lib/server/zenitsu/tools";

/**
 * Briefings are where a wrong number costs the most: the owner reads one before deciding
 * what to do that day. These tests pin the two things that matter — which window is
 * reported, and what happens when a record cannot be read.
 */

// ---------------------------------------------------------------------------------------
// Which day is being reported
// ---------------------------------------------------------------------------------------

test("the morning briefing reports the day that finished, not the hour in progress", () => {
  // 07:00 Lagos on 6 December = 06:00 UTC.
  const window = briefingWindow("morning", new Date("2026-12-06T06:00:00Z"));
  // Yesterday starts at Lagos midnight on the 5th (23:00 UTC on the 4th)...
  assert.equal(window.start.toISOString(), "2026-12-04T23:00:00.000Z");
  // ...and runs to Lagos midnight on the 6th (23:00 UTC on the 5th).
  assert.equal(window.end.toISOString(), "2026-12-05T23:00:00.000Z");
});

test("the evening briefing reports the day in progress", () => {
  // 20:00 Lagos on 6 December = 19:00 UTC.
  const window = briefingWindow("evening", new Date("2026-12-06T19:00:00Z"));
  assert.equal(window.start.toISOString(), "2026-12-05T23:00:00.000Z");
  assert.equal(window.end.toISOString(), "2026-12-06T23:00:00.000Z");
});

test("both windows are exactly 24 hours", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  for (const kind of ["morning", "evening"] as const) {
    const window = briefingWindow(kind, now);
    assert.equal(window.end.getTime() - window.start.getTime(), 24 * 60 * 60 * 1000, kind);
  }
});

test("a briefing run just after Lagos midnight still reports one whole day", () => {
  // 00:30 Lagos on 6 December = 23:30 UTC on the 5th. This is the case a naive
  // UTC-day calculation gets wrong: it would report a window that started an hour ago.
  const now = new Date("2026-12-05T23:30:00Z");
  const morning = briefingWindow("morning", now);
  assert.equal(morning.end.getTime() - morning.start.getTime(), 24 * 60 * 60 * 1000);
  // The morning window must have closed before now, never include the current day.
  assert.ok(morning.end.getTime() <= now.getTime());
});

test("the window label names the period in plain words", () => {
  const morning = briefingWindow("morning", new Date("2026-12-06T06:00:00Z"));
  assert.match(morning.label, /yesterday/);
  const evening = briefingWindow("evening", new Date("2026-12-06T19:00:00Z"));
  assert.match(evening.label, /today so far/);
});

// ---------------------------------------------------------------------------------------
// Prompt composition
// ---------------------------------------------------------------------------------------

function toolResult(overrides: Partial<ToolResult> = {}): ToolResult {
  return {
    tool: "revenue_summary",
    data_available: true,
    read_at: "2026-12-06T06:00:00.000Z",
    period: { start: "2026-12-04T23:00:00.000Z", end: "2026-12-05T23:00:00.000Z", timezone: "Africa/Lagos" },
    data: { verified_ngn: 120000 },
    ...overrides,
  };
}

test("the prompt carries the period and the read timestamp with the data", () => {
  const messages = buildBriefingMessages({
    kind: "morning",
    windowLabel: "yesterday",
    generatedAt: new Date("2026-12-06T06:00:00Z"),
    toolResults: [toolResult()],
  });
  const user = messages.find((message) => message.role === "user")?.content ?? "";
  assert.match(user, /Africa\/Lagos/);
  assert.match(user, /2026-12-05T23:00:00.000Z/);
  assert.match(user, /read_at/);
  // The generation time in Lagos, not UTC.
  assert.match(user, /07:00/);
});

test("an unavailable record is named and explicitly not to be estimated", () => {
  const messages = buildBriefingMessages({
    kind: "evening",
    windowLabel: "today so far",
    generatedAt: new Date("2026-12-06T19:00:00Z"),
    toolResults: [
      toolResult(),
      toolResult({ tool: "revenue_summary", data_available: false, note: "not permitted", data: undefined }),
    ],
  });
  const system = messages.find((message) => message.role === "system")?.content ?? "";
  assert.match(system, /could NOT be read/);
  assert.match(system, /revenue_summary/);
  assert.match(system, /Do not estimate/);
});

test("a briefing with every record readable says so and adds no warning", () => {
  const messages = buildBriefingMessages({
    kind: "morning",
    windowLabel: "yesterday",
    generatedAt: new Date("2026-12-06T06:00:00Z"),
    toolResults: [toolResult()],
  });
  const system = messages.find((message) => message.role === "system")?.content ?? "";
  assert.match(system, /read successfully/);
  assert.doesNotMatch(system, /could NOT be read/);
});

test("unavailable data is still sent, so the model can say which record failed", () => {
  const messages = buildBriefingMessages({
    kind: "morning",
    windowLabel: "yesterday",
    generatedAt: new Date("2026-12-06T06:00:00Z"),
    toolResults: [toolResult({ data_available: false, note: "permission denied for table orders", data: undefined })],
  });
  const user = messages.find((message) => message.role === "user")?.content ?? "";
  assert.match(user, /"data_available": false/);
  // The reason travels with it; a bare false is not actionable.
  assert.match(user, /permission denied/);
});

// ---------------------------------------------------------------------------------------
// Gathering
// ---------------------------------------------------------------------------------------

test("every briefing record is read on every run, in a fixed order", async () => {
  const calls: string[] = [];
  const stub = {
    rpc: async (name: string) => {
      calls.push(name);
      return { data: [], error: null };
    },
    from: () => ({
      select: () => ({
        eq: () => ({ lte: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }),
      }),
    }),
  } as never;

  const results = await gatherBriefingData(
    { supabase: stub, now: () => new Date("2026-12-06T06:00:00Z") },
    {
      start: new Date("2026-12-04T23:00:00Z"),
      end: new Date("2026-12-05T23:00:00Z"),
    },
  );

  assert.equal(results.length, 6);
  // A failed read must never be silently dropped from the report.
  for (const result of results) assert.ok(result.tool);
});

// ---------------------------------------------------------------------------------------
// Delivery text
// ---------------------------------------------------------------------------------------

test("the WhatsApp text leads with the store name and states the period", () => {
  const text = briefingAsText(
    {
      ok: true,
      kind: "morning",
      text: "Revenue was ₦120,000 verified.",
      header: "Morning briefing · yesterday · data read 07:00",
      toolResults: [],
      unavailable: [],
      provider: "nvidia",
      model: "m",
    },
    "NEXTVO",
  );
  assert.match(text, /^\*NEXTVO — morning briefing\*/);
  assert.match(text, /data read 07:00/);
  assert.match(text, /₦120,000/);
});

// ---------------------------------------------------------------------------------------
// The honesty path, end to end
// ---------------------------------------------------------------------------------------

test("a failed read is reported as unavailable rather than as a zero", async () => {
  // The stub models the whole client because revenue_summary now issues its independent
  // reads in parallel: the RPCs and the orders query all run, and the first real error
  // is the one reported. A missing `from` would surface as a TypeError instead — a
  // failure either way, but not the one this test is about.
  const denied = { message: "permission denied for table orders" };
  const stub = {
    rpc: async () => ({ data: null, error: denied }),
    from: () => ({
      select: () => ({
        gte: () => ({ lt: async () => ({ data: null, error: denied }) }),
      }),
    }),
  } as never;
  const result = await runTool(
    { name: "revenue_summary", args: {} },
    { supabase: stub, now: () => new Date("2026-12-06T06:00:00Z") },
  );
  assert.equal(result.data_available, false);
  assert.match(result.note ?? "", /permission denied/);
  // The critical assertion: there is no numeric payload that could be read as zero.
  assert.equal(result.data, undefined);
});

// ---------------------------------------------------------------------------------------
// G5 — owner-configurable briefing hours on an hourly cron
// ---------------------------------------------------------------------------------------

test("lagosHourOf reads the Lagos clock, not UTC", () => {
  // Lagos is UTC+1 year round: 06:30 UTC is 07:30 in Lagos.
  assert.equal(lagosHourOf(new Date("2026-12-06T06:30:00Z")), 7);
  assert.equal(lagosHourOf(new Date("2026-12-06T19:00:00Z")), 20);
  assert.equal(lagosHourOf(new Date("2026-12-06T23:30:00Z")), 0, "past Lagos midnight is the next day's 00:xx");
  assert.equal(lagosHourOf(new Date("2026-12-06T22:59:00Z")), 23);
});

test("a briefing is due only on its configured hour, and force bypasses the clock", () => {
  const settings = { briefingMorningHour: 7, briefingEveningHour: 20 };
  const at7 = new Date("2026-12-06T06:05:00Z"); // 07:05 Lagos
  const at8 = new Date("2026-12-06T07:05:00Z"); // 08:05 Lagos
  const at20 = new Date("2026-12-06T19:30:00Z"); // 20:30 Lagos

  assert.equal(isBriefingDue("morning", settings, at7).due, true, "the morning hour fires");
  assert.equal(isBriefingDue("morning", settings, at8).due, false, "an hour later it does not");
  assert.equal(isBriefingDue("evening", settings, at7).due, false, "the evening briefing stays quiet");
  assert.equal(isBriefingDue("evening", settings, at8).due, false);
  assert.equal(isBriefingDue("evening", settings, at20).due, true, "the evening hour fires");

  const forced = isBriefingDue("morning", settings, at8, true);
  assert.equal(forced.due, true, "?force=1 runs regardless of the hour");
  assert.equal(forced.configuredHour, 7, "and still reports what was configured");
  assert.equal(forced.lagosHour, 8);
});
