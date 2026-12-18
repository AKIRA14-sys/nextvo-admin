/**
 * Part 2 (live clock): Africa/Lagos conversions for known instants (midnight, month
 * and year transitions, fixed UTC+1 with no DST), the get_current_datetime tool, and
 * the per-turn prompt injection — rebuilt from a fresh server `now()` on every turn,
 * never cached and never read from conversation history.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { clockPromptBlock, currentLagosClock, LAGOS_TIMEZONE } from "../src/lib/server/zenitsu/clock";

const conversationSrc = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");
const toolsSrc = readFileSync("src/lib/server/zenitsu/tools.ts", "utf8");

describe("currentLagosClock — real conversions, not hardcoded strings", () => {
  it("converts a UTC instant to Lagos (UTC+1)", () => {
    const clock = currentLagosClock(new Date("2026-01-01T00:30:00Z"));
    assert.equal(clock.date, "2026-01-01");
    assert.equal(clock.time, "01:30:00");
    assert.equal(clock.day_of_week, "Thursday");
    assert.equal(clock.timezone, "Africa/Lagos");
    assert.equal(clock.utc_timestamp, "2026-01-01T00:30:00Z");
    assert.equal(clock.local_iso, "2026-01-01T01:30:00+01:00");
  });

  it("crosses midnight into the next Lagos day", () => {
    const clock = currentLagosClock(new Date("2026-01-01T23:30:00Z"));
    assert.equal(clock.date, "2026-01-02", "23:30 UTC is already the next day in Lagos");
    assert.equal(clock.time, "00:30:00");
    assert.equal(clock.day_of_week, "Friday");
    assert.equal(clock.local_iso, "2026-01-02T00:30:00+01:00");
  });

  it("crosses a month boundary", () => {
    const clock = currentLagosClock(new Date("2026-05-31T23:30:00Z"));
    assert.equal(clock.date, "2026-06-01");
    assert.equal(clock.time, "00:30:00");
    assert.equal(clock.day_of_week, "Monday");
  });

  it("crosses a year boundary", () => {
    const clock = currentLagosClock(new Date("2026-12-31T23:30:00Z"));
    assert.equal(clock.date, "2027-01-01");
    assert.equal(clock.time, "00:30:00");
    assert.equal(clock.day_of_week, "Friday");
    assert.equal(clock.local_iso, "2027-01-01T00:30:00+01:00");
  });

  it("stays UTC+1 in both January and July (Nigeria has no DST)", () => {
    const jan = currentLagosClock(new Date("2026-01-15T12:00:00Z"));
    const jul = currentLagosClock(new Date("2026-07-15T12:00:00Z"));
    assert.ok(jan.local_iso.endsWith("+01:00"));
    assert.ok(jul.local_iso.endsWith("+01:00"));
    assert.equal(jan.time, "13:00:00");
    assert.equal(jul.time, "13:00:00");
  });

  it("human_readable carries date, time, day and the Lagos zone", () => {
    const clock = currentLagosClock(new Date("2026-06-15T09:05:00Z"));
    assert.ok(clock.human_readable.includes("2026-06-15"));
    assert.ok(clock.human_readable.includes("10:05:00"));
    assert.ok(clock.human_readable.includes("Monday"));
    assert.ok(clock.human_readable.includes("Africa/Lagos"));
    assert.ok(clock.human_readable.includes("morning"), "morning/afternoon/evening is derived from the server hour");
  });

  it("uses the fixed Africa/Lagos zone constant", () => {
    assert.equal(LAGOS_TIMEZONE, "Africa/Lagos");
  });
});

describe("prompt injection — fresh every turn, never cached", () => {
  it("runZenitsuTurn pushes a clock block built from the turn's own now()", () => {
    assert.ok(
      conversationSrc.includes("systemParts.push(clockPromptBlock(now()))"),
      "the clock block is pushed inside runZenitsuTurn from the per-turn now()",
    );
    const nowIdx = conversationSrc.indexOf("const now = options.now ?? (() => new Date());");
    const pushIdx = conversationSrc.indexOf("systemParts.push(clockPromptBlock(now()))");
    assert.ok(nowIdx > 0 && pushIdx > nowIdx, "now() is defined in the same function before the push");
  });

  it("has no module-level or cached clock", () => {
    assert.ok(!/const\s+CLOCK\s*=/i.test(conversationSrc), "no module-scope clock constant");
    assert.ok(!/let\s+cachedClock/i.test(conversationSrc), "no cached clock");
    const src = readFileSync("src/lib/server/zenitsu/clock.ts", "utf8");
    assert.ok(
      !/export function clockPromptBlock\(now: Date =/.test(src),
      "clockPromptBlock takes the instant as a required argument — no default to fall back on",
    );
  });

  it("the block tells the model this timestamp beats memory", () => {
    const block = clockPromptBlock(new Date("2026-06-15T09:05:00Z"));
    assert.ok(block.includes("2026-06-15"));
    assert.ok(block.includes("Africa/Lagos"));
    assert.ok(/single source of truth/i.test(block));
    assert.ok(/never compute these from memory/i.test(block));
  });

  it("is rebuilt per call — two turns at different instants differ", () => {
    const a = clockPromptBlock(new Date("2026-06-15T09:05:00Z"));
    const b = clockPromptBlock(new Date("2026-06-15T09:06:00Z"));
    assert.notEqual(a, b, "freshness across turns");
  });
});

describe("get_current_datetime tool", () => {
  it("is declared, dispatched and allowed in both chat and call", () => {
    assert.ok(toolsSrc.includes('name: "get_current_datetime"'), "definition exists");
    assert.ok(toolsSrc.includes("currentLagosClock(now)"), "dispatch reads the live clock");
    assert.ok(toolsSrc.includes('| "get_current_datetime"'), "part of the ToolName union");
    assert.ok(conversationSrc.includes('"get_current_datetime"'), "present in the tool sets");
    const chatIdx = conversationSrc.indexOf("export const CHAT_TOOLS");
    const callIdx = conversationSrc.indexOf("export const CALL_TOOLS");
    const chatBlock = conversationSrc.slice(chatIdx, callIdx);
    const callBlock = conversationSrc.slice(callIdx, callIdx + 1200);
    assert.ok(chatBlock.includes('"get_current_datetime"'), "allowed in chat");
    assert.ok(callBlock.includes('"get_current_datetime"'), "allowed on calls");
  });

  it("returns every field the requirement asks for", () => {
    const clock = currentLagosClock(new Date("2026-06-15T09:05:00Z"));
    for (const key of ["date", "time", "day_of_week", "timezone", "utc_timestamp", "local_iso", "human_readable"]) {
      assert.ok(key in clock, `missing ${key}`);
    }
  });
});
