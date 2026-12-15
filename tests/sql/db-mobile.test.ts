import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 16 verification against a real Postgres.
 *
 * The mobile additions are small but security-shaped: a push token is a capability to ring
 * a phone, a call event log is an audit trail, and a summary is written prose about a
 * private conversation. The cases that matter are the refusals: another admin's device,
 * another admin's call, a summary for a live call, a forged server origin, and a
 * signed-in client trying to make Zenitsu ring.
 */

const MIGRATION = "20261215100000_nextvo_zenitsu_mobile.sql";

let h: Harness;
const ADMIN = "f0000000-0000-4000-8000-000000000001";
const ADMIN_B = "f0000000-0000-4000-8000-000000000002";
const CUSTOMER = "f0000000-0000-4000-8000-000000000003";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", CUSTOMER, sql, params, {});
const asService = <T>(sql: string, params: unknown[] = []) => h.as<T>("service_role", null, sql, params);

const TOKEN_A = "token-a-".padEnd(64, "a");
const TOKEN_B = "token-b-".padEnd(64, "b");

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'mobile@nextvo.test'), ($2,'other-mobile@nextvo.test'), ($3,'shopper-mobile@nextvo.test')`,
    [ADMIN, ADMIN_B, CUSTOMER],
  );
  // The suite dispatches several rings inside a second; the minimum-gap rule is a real
  // product behaviour tested elsewhere and would mask the behaviours here.
  await h.raw(
    `update public.nextvo_notification_rules set min_minutes_between = 0, max_per_day = 500, quiet_from_hour = 0, quiet_to_hour = 0`,
  );
  await h.raw(
    `insert into public.nextvo_zenitsu_call_preferences (admin_id, max_calls_per_day) values ($1, 20), ($2, 20)
     on conflict (admin_id) do update set max_calls_per_day = 20`,
    [ADMIN, ADMIN_B],
  );
});

after(async () => {
  await h?.close();
});

/** Ends ANY open or ringing call for either admin, so one-live-call does not leak between tests. */
async function closeAllCalls() {
  await h.raw(
    `update public.nextvo_call_sessions set ended_at = now(),
       status = case when status = 'connecting' then 'failed' else 'ended' end
     where ended_at is null`,
  );
}

// -------------------------------------------------------------------------------------
// The phone can start a call; it is recorded as a mobile outgoing call
// -------------------------------------------------------------------------------------

test("a call started from the phone is recorded as mobile and outgoing", async () => {
  await closeAllCalls();
  const [row] = await asAdmin<{ id: string; transport: string; direction: string; status: string }>(
    "select * from public.nextvo_call_start_mobile(null)",
  );
  assert.equal(row.transport, "mobile");
  assert.equal(row.direction, "outgoing");
  assert.equal(row.status, "connecting");

  // And the one-live-call rule still applies to it.
  await assert.rejects(() => asAdmin("select * from public.nextvo_call_start_mobile(null)"), /already in progress/i);
  // And it shares the rule with the web start function.
  await assert.rejects(() => asAdmin("select * from public.nextvo_call_start(null)"), /already in progress/i);
});

test("a customer cannot start a mobile call", async () => {
  await closeAllCalls();
  await assert.rejects(() => asCustomer("select * from public.nextvo_call_start_mobile(null)"), /Administrator/i);
});

// -------------------------------------------------------------------------------------
// Origin: a device turn is allowed; a forged server turn is not
// -------------------------------------------------------------------------------------

test("a phone may record a device turn, and it makes the call active", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  const [turn] = await asAdmin<{ origin: string; seq: number }>(
    "select * from public.nextvo_call_add_turn($1,'owner','hello from the phone','device',null)",
    [started.id],
  );
  assert.equal(turn.origin, "device");
  assert.equal(turn.seq, 1);

  const [session] = await asAdmin<{ status: string }>("select status from public.nextvo_call_sessions where id = $1", [
    started.id,
  ]);
  assert.equal(session.status, "active");
});

test("a phone still cannot claim a server origin", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_call_add_turn($1,'owner','forged','server',null)", [started.id]),
    /cannot record an origin of server/i,
  );
});

test("a service-role connection may still record a server turn", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  const [turn] = await asService<{ origin: string }>(
    "select * from public.nextvo_call_add_turn($1,'zenitsu','answer','server',null)",
    [started.id],
  );
  assert.equal(turn.origin, "server");
});

test("the check constraints accept the new values and still refuse unknown ones", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  // A direct write to transport is refused by the column-scoped grant before any check.
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_sessions set transport = 'carrier-pigeon' where id = $1", [started.id]),
    /permission denied/i,
  );
  await h.raw(`update public.nextvo_call_sessions set transport = 'mobile' where id = $1`, [started.id]);
  await assert.rejects(
    () => h.raw(`update public.nextvo_call_sessions set transport = 'carrier-pigeon' where id = $1`, [started.id]),
    /check constraint|violates/i,
  );
});

// -------------------------------------------------------------------------------------
// The event log is written by the database, not by callers
// -------------------------------------------------------------------------------------

test("creating, changing and ending a call records each transition", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','hi','device',null)", [started.id]);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [started.id]);

  const events = await asAdmin<{ event_type: string; detail: Record<string, unknown> }>(
    "select event_type, detail from public.nextvo_call_events where session_id = $1 order by id",
    [started.id],
  );
  assert.deepEqual(
    events.map((event) => event.event_type),
    ["created", "status_changed", "status_changed"],
  );
  assert.equal(events[0].detail.status, "connecting");
  assert.equal(events[0].detail.transport, "mobile");
  assert.equal(events[1].detail.to, "active");
  assert.equal(events[2].detail.to, "ended");
});

test("call events cannot be written, edited or deleted by a signed-in client", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await assert.rejects(
    () =>
      asAdmin(
        `insert into public.nextvo_call_events (session_id, admin_id, event_type)
         values ($1, $2, 'push_sent')`,
        [started.id, ADMIN],
      ),
    /permission denied/i,
  );
  const [row] = await asAdmin<{ id: number }>(
    "select id from public.nextvo_call_events where session_id = $1 limit 1",
    [started.id],
  );
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_events set event_type = 'push_failed' where id = $1", [row.id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => asAdmin("delete from public.nextvo_call_events where id = $1", [row.id]),
    /permission denied/i,
  );
});

test("one admin cannot read another admin's call events", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  const seen = await asAdminB<{ id: number }>("select id from public.nextvo_call_events where session_id = $1", [
    started.id,
  ]);
  assert.equal(seen.length, 0);
});

// -------------------------------------------------------------------------------------
// Summaries
// -------------------------------------------------------------------------------------

test("a summary cannot be saved for a live call", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await assert.rejects(
    () =>
      asAdmin("select public.nextvo_call_summary_save($1, 'A summary.', '[\"follow up\"]'::jsonb, 'nvidia', 'model')", [
        started.id,
      ]),
    /Only a finished call/i,
  );
});

test("a summary is saved once, returned on repeat, and validated", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [started.id]);

  const [saved] = await asAdmin<{ summary: string; follow_ups: string[]; provider: string; model: string }>(
    "select * from public.nextvo_call_summary_save($1, 'Discussed stock and revenue.', '[\"Reorder blenders\"]'::jsonb, 'nvidia', 'model-x')",
    [started.id],
  );
  assert.equal(saved.summary, "Discussed stock and revenue.");
  assert.deepEqual(saved.follow_ups, ["Reorder blenders"]);
  assert.equal(saved.provider, "nvidia");

  // A second save returns the first row rather than failing or overwriting.
  const [again] = await asAdmin<{ id: string; summary: string }>(
    "select * from public.nextvo_call_summary_save($1, 'A different summary.', '[]'::jsonb, null, null)",
    [started.id],
  );
  assert.equal(again.summary, "Discussed stock and revenue.");

  // Follow-ups are validated: non-string items, empty strings and more than ten are refused.
  await closeAllCalls();
  const [second] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [second.id]);
  await assert.rejects(
    () => asAdmin("select public.nextvo_call_summary_save($1, 'x', '[1]'::jsonb, null, null)", [second.id]),
    /Each follow-up/i,
  );
  await assert.rejects(
    () =>
      asAdmin(
        "select public.nextvo_call_summary_save($1, 'x', (select jsonb_agg('item ' || g) from generate_series(1, 11) g), null, null)",
        [second.id],
      ),
    /At most ten/i,
  );
  await assert.rejects(
    () => asAdmin("select public.nextvo_call_summary_save($1, '   ', '[]'::jsonb, null, null)", [second.id]),
    /summary is required/i,
  );
});

test("one admin cannot summarise another admin's call", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [started.id]);
  await assert.rejects(
    () => asAdminB("select public.nextvo_call_summary_save($1, 'Not mine.', '[]'::jsonb, null, null)", [started.id]),
    /does not exist/i,
  );
});

test("a customer cannot read or write summaries", async () => {
  const rows = await asCustomer<{ id: string }>("select id from public.nextvo_call_summaries");
  assert.equal(rows.length, 0);
  await assert.rejects(
    () => asCustomer("select public.nextvo_call_summary_save(gen_random_uuid(), 'x', '[]'::jsonb, null, null)"),
    /Administrator/i,
  );
});

// -------------------------------------------------------------------------------------
// Mobile history and detail
// -------------------------------------------------------------------------------------

test("mobile history includes direction, transport and the summary, scoped to the owner", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','remember the blender supplier','device',null)", [
    started.id,
  ]);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [started.id]);
  await asAdmin("select public.nextvo_call_summary_save($1, 'Supplier delay discussed.', '[]'::jsonb, null, null)", [
    started.id,
  ]);

  const rows = await asAdmin<{ id: string; direction: string; transport: string; summary: string }>(
    "select * from public.nextvo_call_history_mobile($1, 50, 0)",
    ["blender"],
  );
  assert.ok(rows.some((row) => row.id === started.id));
  const mine = rows.find((row) => row.id === started.id)!;
  assert.equal(mine.direction, "outgoing");
  assert.equal(mine.transport, "mobile");
  assert.equal(mine.summary, "Supplier delay discussed.");

  const theirs = await asAdminB<{ id: string }>("select * from public.nextvo_call_history_mobile($1, 50, 0)", [
    "blender",
  ]);
  assert.equal(theirs.length, 0, "another admin's search sees nothing");
});

test("call detail returns the transcript and summary, and null for a foreign call", async () => {
  await closeAllCalls();
  const [started] = await asAdmin<{ id: string }>("select * from public.nextvo_call_start_mobile(null)");
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','first line','device',null)", [started.id]);
  await asAdmin("select * from public.nextvo_call_add_turn($1,'zenitsu','second line','device',null)", [started.id]);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [started.id]);

  const detail = await asAdmin<{
    nextvo_call_detail: {
      session: { id: string; transport: string };
      turns: Array<{ content: string }>;
      summary: null;
    };
  }>("select public.nextvo_call_detail($1)", [started.id]);
  const value = detail[0].nextvo_call_detail;
  assert.equal(value.session.id, started.id);
  assert.equal(value.session.transport, "mobile");
  assert.deepEqual(
    value.turns.map((turn) => turn.content),
    ["first line", "second line"],
  );
  assert.equal(value.summary, null);

  const foreign = await asAdminB<{ nextvo_call_detail: unknown }>("select public.nextvo_call_detail($1)", [started.id]);
  assert.equal(foreign[0].nextvo_call_detail, null);
});

// -------------------------------------------------------------------------------------
// Push devices
// -------------------------------------------------------------------------------------

test("a device registers through the definer function and re-registration updates the row", async () => {
  const [first] = await asAdmin<{ id: string; token: string; active: boolean }>(
    "select * from public.nextvo_push_device_register($1, 'Pixel 8', '1.0.0', 'android')",
    [TOKEN_A],
  );
  assert.ok(first.id);
  assert.equal(first.active, true);

  const [again] = await asAdmin<{ id: string; device_name: string }>(
    "select * from public.nextvo_push_device_register($1, 'Pixel 8 Pro', '1.0.1', 'android')",
    [TOKEN_A],
  );
  assert.equal(again.id, first.id, "same token, same row");
  assert.equal(again.device_name, "Pixel 8 Pro");

  const rows = await asAdmin<{ id: string }>("select id from public.nextvo_push_devices where token = $1", [TOKEN_A]);
  assert.equal(rows.length, 1);
});

test("a token is validated: too short and unknown platforms are refused", async () => {
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_push_device_register('short', null, null, 'android')"),
    /token is required/i,
  );
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_push_device_register($1, null, null, 'ios')", [TOKEN_B]),
    /Unsupported device platform/i,
  );
  await assert.rejects(
    () => asCustomer("select * from public.nextvo_push_device_register($1, null, null, 'android')", [TOKEN_B]),
    /Administrator/i,
  );
});

test("one admin cannot see or revoke another admin's device", async () => {
  await asAdmin("select * from public.nextvo_push_device_register($1, 'Owner phone', '1.0.0', 'android')", [TOKEN_A]);

  const seenByB = await asAdminB<{ id: string }>("select id from public.nextvo_push_devices");
  assert.equal(seenByB.length, 0);

  const [revokedByB] = await asAdminB<{ nextvo_push_device_revoke: boolean }>(
    "select public.nextvo_push_device_revoke($1)",
    [TOKEN_A],
  );
  assert.equal(revokedByB.nextvo_push_device_revoke, false, "another admin's revoke touches nothing");

  const [stillActive] = await h.raw<{ active: boolean }>(
    "select active from public.nextvo_push_devices where token = $1",
    [TOKEN_A],
  );
  assert.equal(stillActive.active, true);
});

test("a signed-in client cannot write the devices table directly", async () => {
  await assert.rejects(
    () =>
      asAdmin(`insert into public.nextvo_push_devices (admin_id, token) values ($1, $2)`, [
        ADMIN,
        "direct-insert-".padEnd(64, "z"),
      ]),
    /permission denied/i,
  );
  await assert.rejects(() => asAdmin("update public.nextvo_push_devices set active = false"), /permission denied/i);
  await assert.rejects(() => asAdmin("delete from public.nextvo_push_devices"), /permission denied/i);
});

test("the owner revokes their own device", async () => {
  await asAdmin("select * from public.nextvo_push_device_register($1, 'Owner phone', '1.0.0', 'android')", [TOKEN_A]);
  const [result] = await asAdmin<{ nextvo_push_device_revoke: boolean }>(
    "select public.nextvo_push_device_revoke($1)",
    [TOKEN_A],
  );
  assert.equal(result.nextvo_push_device_revoke, true);
  const [row] = await h.raw<{ active: boolean; revoked_at: string | null }>(
    "select active, revoked_at from public.nextvo_push_devices where token = $1",
    [TOKEN_A],
  );
  assert.equal(row.active, false);
  assert.ok(row.revoked_at);
});

// -------------------------------------------------------------------------------------
// Briefing rings: service-role only, gated, one ring at a time
// -------------------------------------------------------------------------------------

test("a signed-in client cannot dispatch a briefing call", async () => {
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_dispatch_briefing_call('morning', 'Good morning.', 'Morning briefing')"),
    /Service role required|permission denied/i,
  );
});

test("a briefing call rings an admin who has a registered device", async () => {
  await closeAllCalls();
  await h.raw("update public.nextvo_push_devices set active = false");
  await asAdmin("select * from public.nextvo_push_device_register($1, 'Owner phone', '1.0.0', 'android')", [TOKEN_A]);

  const rows = await asService<{ outcome: string; target_admin: string; call_id: string | null }>(
    "select * from public.nextvo_dispatch_briefing_call('morning', 'Sir, the morning briefing: revenue is on track.', 'Morning briefing')",
  );
  const ring = rows.find((row) => row.target_admin === ADMIN);
  assert.ok(ring, "the admin with a device is rung");
  assert.equal(ring.outcome, "ringing");
  assert.ok(ring.call_id);

  const [session] = await h.raw<{ status: string; direction: string; ring_reason: string; opening_message: string }>(
    "select status, direction, ring_reason, opening_message from public.nextvo_call_sessions where id = $1",
    [ring.call_id],
  );
  assert.equal(session.status, "ringing");
  assert.equal(session.direction, "incoming");
  assert.equal(session.ring_reason, "Morning briefing");
  assert.match(session.opening_message, /morning briefing/);

  // A second briefing ring while one is ringing is deferred, not stacked.
  const again = await asService<{ outcome: string; target_admin: string }>(
    "select * from public.nextvo_dispatch_briefing_call('evening', 'Evening briefing.', 'Evening briefing')",
  );
  const deferred = again.find((row) => row.target_admin === ADMIN);
  assert.ok(deferred);
  assert.ok(["deferred", "suppressed"].includes(deferred.outcome), `expected no second ring, got ${deferred.outcome}`);
});

test("a briefing call respects the incoming-calls switch and refuses an unknown kind", async () => {
  await closeAllCalls();
  await h.raw("update public.nextvo_zenitsu_call_preferences set event_calls_enabled = false where admin_id = $1", [
    ADMIN,
  ]);

  const rows = await asService<{ outcome: string; target_admin: string; detail: string | null }>(
    "select * from public.nextvo_dispatch_briefing_call('morning', 'Good morning.', 'Morning briefing')",
  );
  const suppressed = rows.find((row) => row.target_admin === ADMIN);
  assert.ok(suppressed);
  assert.equal(suppressed.outcome, "suppressed");
  assert.equal(suppressed.detail, "disabled");

  await h.raw("update public.nextvo_zenitsu_call_preferences set event_calls_enabled = true where admin_id = $1", [
    ADMIN,
  ]);
  await assert.rejects(
    () => asService("select * from public.nextvo_dispatch_briefing_call('midday', 'x', 'y')"),
    /Unknown briefing kind/i,
  );
});

// -------------------------------------------------------------------------------------
// Reversibility
// -------------------------------------------------------------------------------------

test("the migration rolls back cleanly and applies again", async () => {
  const upSql = readFileSync(join(process.cwd(), "supabase", "migrations", MIGRATION), "utf8");
  const downSql = readFileSync(
    join(process.cwd(), "supabase", "migrations", "down", `${MIGRATION.replace(/\.sql$/, ".down.sql")}`),
    "utf8",
  );

  const before = await h.raw<{ present: string }>(`select to_regclass('public.nextvo_push_devices')::text as present`);
  assert.equal(before[0].present, "nextvo_push_devices", "the table exists before rollback");

  // The down file restores the old constraints; clear rows that depend on the widened
  // values first, as an operator removing the feature would.
  await h.raw("update public.nextvo_call_sessions set transport = 'browser' where transport = 'mobile'");
  await h.raw("update public.nextvo_call_turns set origin = 'typed' where origin = 'device'");
  await h.db.exec(downSql);

  for (const table of ["nextvo_push_devices", "nextvo_call_events", "nextvo_call_summaries"]) {
    const rows = await h.raw<{ present: string | null }>(`select to_regclass('public.${table}') as present`);
    assert.equal(rows[0].present, null, `${table} should be gone`);
  }
  const fns = await h.raw<{ proname: string }>(
    `select proname from pg_proc where proname in (
       'nextvo_call_start_mobile','nextvo_call_summary_save','nextvo_push_device_register',
       'nextvo_push_device_revoke','nextvo_dispatch_briefing_call','nextvo_call_history_mobile',
       'nextvo_call_detail','nextvo_record_call_event'
     )`,
  );
  assert.equal(fns.length, 0, "the functions should be gone");

  await h.db.exec(upSql);

  const restored = await h.raw<{ present: string }>(
    `select to_regclass('public.nextvo_push_devices')::text as present`,
  );
  assert.equal(restored[0].present, "nextvo_push_devices", "the up file applies again after a rollback");
});
