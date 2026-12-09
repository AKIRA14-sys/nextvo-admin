import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Vercel validates `vercel.json` at *deploy* time, not at build time, so a bad cron
 * expression typechecks, lints, tests and builds perfectly and then takes the whole
 * deployment down. That is what happened when this feature scheduled the dispatcher to run
 * every five minutes: the repo was green and production silently stopped updating at the
 * previous commit.
 *
 * These assertions encode the plan's rules so the failure moves from Vercel's deploy step
 * to a unit test that runs in CI.
 */

const config = JSON.parse(readFileSync(join(process.cwd(), "vercel.json"), "utf8")) as {
  crons?: { path: string; schedule: string }[];
};

/** Expands one cron field: star, star-slash-step, a-b, a,b,c, or a literal, to its values. */
function fieldValues(field: string, min: number, max: number): number[] {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepRaw] = part.split("/");
    const step = stepRaw ? Number(stepRaw) : 1;
    assert.ok(Number.isInteger(step) && step > 0, `bad step in "${field}"`);

    let lo = min;
    let hi = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = b === undefined ? lo : Number(b);
    }
    assert.ok(Number.isInteger(lo) && Number.isInteger(hi), `bad field "${field}"`);
    assert.ok(lo >= min && hi <= max && lo <= hi, `field "${field}" out of range`);

    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return [...out].sort((x, y) => x - y);
}

/**
 * How many times an expression fires *on a day it fires at all*.
 *
 * Only minute and hour multiply: the day, month and weekday fields choose which days are
 * eligible, they do not add extra firings inside one day. `0 5 * * *` is therefore one run
 * per day, not 1 x 1 x 31 x 12 x 7.
 */
function runsPerDay(schedule: string): number {
  const fields = schedule.trim().split(/\s+/);
  assert.equal(fields.length, 5, `"${schedule}" is not a five-field cron expression`);
  const [min, hour, dom, mon, dow] = fields;
  // Validated even though they do not multiply, so a malformed day field still fails here.
  fieldValues(dom, 1, 31);
  fieldValues(mon, 1, 12);
  fieldValues(dow, 0, 6);
  return fieldValues(min, 0, 59).length * fieldValues(hour, 0, 23).length;
}

test("every cron in vercel.json is a valid five-field expression", () => {
  assert.ok(config.crons?.length, "expected at least one cron");
  for (const cron of config.crons) {
    assert.match(cron.path, /^\//, `${cron.path} must be a path`);
    assert.doesNotThrow(() => runsPerDay(cron.schedule), cron.schedule);
  }
});

test("no cron runs more often than Vercel's Hobby plan allows", () => {
  // Hobby: "Once per day". A more frequent expression is not downgraded, it is rejected
  // during deployment and the entire deploy fails. Set these paths daily until the plan
  // is upgraded — see docs/ZENITSU_MIGRATIONS.md, "Operational note".
  for (const cron of config.crons ?? []) {
    const perDay = runsPerDay(cron.schedule);
    assert.ok(perDay <= 24, `${cron.path} ("${cron.schedule}") runs ${perDay}x/day; Hobby allows once per day`);
  }
});

test("the event-call reconciler is scheduled daily, not every few minutes", () => {
  const cron = config.crons?.find((c) => c.path === "/api/cron/event-calls");
  assert.ok(cron, "the event-call reconciler should stay scheduled");
  assert.equal(runsPerDay(cron.schedule), 1, "a sub-daily schedule is rejected by Hobby and fails the deploy");
});

test("no cron expression would fire more than once a day", () => {
  // Stated separately from the plan check so that upgrading the plan is a deliberate
  // decision that fails a test, rather than a silent change in delivery promises.
  for (const cron of config.crons ?? []) {
    const perDay = runsPerDay(cron.schedule);
    assert.ok(perDay <= 24, `${cron.path} would run ${perDay} times a day — this repo is on a once-daily plan`);
  }
});
