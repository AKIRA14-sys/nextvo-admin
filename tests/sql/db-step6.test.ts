import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 6 verification against a real Postgres.
 *
 * A call is the one surface where a wrong assumption reaches the owner as silence, so
 * most of these tests are about what the database refuses: a second live session, a
 * browser claiming a server transcription, a turn appended to a finished call, and one
 * admin reading another's transcript.
 */

let h: Harness;
const ADMIN = "c0000000-0000-4000-8000-000000000001";
const ADMIN_B = "c0000000-0000-4000-8000-000000000002";
const CUSTOMER = "c0000000-0000-4000-8000-000000000003";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string) => h.as<T>("authenticated", CUSTOMER, sql, [], {});

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'caller@nextvo.test'), ($2,'other@nextvo.test'), ($3,'shopper@nextvo.test')`,
    [ADMIN, ADMIN_B, CUSTOMER],
  );
});

after(async () => {
  await h?.close();
});

async function startCall(admin: string = ADMIN): Promise<string> {
  const [row] = await h.as<{ id: string }>(
    "authenticated",
    admin,
    "select * from public.nextvo_call_start(null)",
    [],
    ADMIN_CLAIMS,
  );
  return row.id;
}

/** Ends whichever session this admin has open, if any. */
async function closeAnyOpenCall(admin: string = ADMIN) {
  const rows = await h.as<{ id: string }>(
    "authenticated",
    admin,
    "select id from public.nextvo_call_sessions where admin_id = $1 and ended_at is null",
    [admin],
    ADMIN_CLAIMS,
  );
  for (const row of rows) {
    await h.as("authenticated", admin, "select * from public.nextvo_call_end($1,'owner')", [row.id], ADMIN_CLAIMS);
  }
}

// -------------------------------------------------------------------------------------
// One live call at a time
// -------------------------------------------------------------------------------------

test("starting a call creates a connecting session owned by this admin", async () => {
  const id = await startCall();
  const [row] = await asAdmin<{ status: string; admin_id: string; transport: string }>(
    "select status, admin_id, transport from public.nextvo_call_sessions where id = $1",
    [id],
  );
  assert.equal(row.status, "connecting");
  assert.equal(row.admin_id, ADMIN);
  assert.equal(row.transport, "browser");
});

test("a second live call for the same admin is refused", async () => {
  // Two tabs both holding a microphone is a bug the owner experiences as echo.
  await assert.rejects(() => asAdmin("select * from public.nextvo_call_start(null)"), /already in progress/i);
});

test("another admin may hold their own call at the same time", async () => {
  // The refusal above is per admin, not global: two people are not echo.
  const id = await startCall(ADMIN_B);
  assert.ok(id);
  const [row] = await asAdminB<{ admin_id: string }>("select admin_id from public.nextvo_call_sessions where id = $1", [
    id,
  ]);
  assert.equal(row.admin_id, ADMIN_B);
});

test("ending a call frees the slot", async () => {
  const [open] = await asAdmin<{ id: string }>(
    "select id from public.nextvo_call_sessions where admin_id = $1 and ended_at is null",
    [ADMIN],
  );
  await asAdmin("select * from public.nextvo_call_end($1, 'owner')", [open.id]);

  const id = await startCall();
  assert.ok(id, "a new call may start once the previous one ended");
});

test("ending an already-ended call is harmless", async () => {
  const [open] = await asAdmin<{ id: string }>(
    "select id from public.nextvo_call_sessions where admin_id = $1 and ended_at is null",
    [ADMIN],
  );
  await asAdmin("select * from public.nextvo_call_end($1, 'owner')", [open.id]);
  // A browser closing a tab fires this twice; the second must not error.
  const [again] = await asAdmin<{ ended_reason: string }>("select * from public.nextvo_call_end($1, 'network')", [
    open.id,
  ]);
  assert.equal(again.ended_reason, "owner", "the first reason is kept");
});

test("a call that never became live is recorded as failed, not ended", async () => {
  const id = await startCall();
  const [row] = await asAdmin<{ status: string }>("select * from public.nextvo_call_end($1, 'error')", [id]);
  assert.equal(row.status, "failed", "a connecting session that died is a failed call");
});

test("an unknown end reason is refused", async () => {
  const id = await startCall();
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_call_end($1, 'because')", [id]),
    /Unknown end reason/i,
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

// -------------------------------------------------------------------------------------
// Turns: origin is enforced, not recorded on trust
// -------------------------------------------------------------------------------------

test("turns are numbered by the database, not by the client", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  for (const text of ["first", "second", "third"]) {
    await asAdmin("select * from public.nextvo_call_add_turn($1,'owner',$2,'browser',null)", [id, text]);
  }
  const rows = await asAdmin<{ seq: number }>(
    "select seq from public.nextvo_call_turns where session_id = $1 order by seq",
    [id],
  );
  assert.deepEqual(
    rows.map((row) => row.seq),
    [1, 2, 3],
    "gap-free and monotonic, so a retry cannot collide",
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("a browser cannot claim a server transcription", async () => {
  // This is the guarantee that makes the origin column mean anything: the weaker
  // guarantee must not be able to dress as the stronger one.
  await closeAnyOpenCall();
  const id = await startCall();
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_call_add_turn($1,'owner','hello','server',null)", [id]),
    /cannot record an origin of server/i,
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("the first owner turn makes the call active", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','hello','browser',null)", [id]);
  const [row] = await asAdmin<{ status: string }>("select status from public.nextvo_call_sessions where id = $1", [id]);
  assert.equal(row.status, "active", "the audio path is live once someone has spoken");
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("a turn cannot be added to an ended call", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_call_add_turn($1,'owner','late','browser',null)", [id]),
    /has ended/i,
  );
});

test("the transcript is append-only", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','hello','browser',null)", [id]);

  await assert.rejects(
    () => asAdmin("update public.nextvo_call_turns set content = 'edited' where session_id = $1", [id]),
    /permission denied/i,
    "a transcript that can be rewritten is not a record",
  );
  await assert.rejects(
    () => asAdmin("delete from public.nextvo_call_turns where session_id = $1", [id]),
    /permission denied/i,
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("a turn captures its offset for the timeline", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  const [row] = await asAdmin<{ at_seconds: string }>(
    "select * from public.nextvo_call_add_turn($1,'owner','at twelve seconds','browser',12.5)",
    [id],
  );
  assert.equal(Number(row.at_seconds), 12.5);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("an over-long turn is refused by the schema", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_call_add_turn($1,'owner',$2,'browser',null)", [id, "x".repeat(8001)]),
    /check constraint|violates/i,
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

// -------------------------------------------------------------------------------------
// Isolation
// -------------------------------------------------------------------------------------

test("one admin cannot read another admin's transcript", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','private call','browser',null)", [id]);

  const seen = await asAdminB<{ content: string }>("select * from public.nextvo_call_transcript($1)", [id]);
  assert.equal(seen.length, 0, "a guessed session id returns nothing, not an error that confirms it exists");

  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("one admin cannot end another admin's call", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await assert.rejects(() => asAdminB("select * from public.nextvo_call_end($1,'owner')", [id]), /does not exist/i);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("one admin cannot append to another admin's call", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await assert.rejects(
    () => asAdminB("select * from public.nextvo_call_add_turn($1,'owner','injected','browser',null)", [id]),
    /does not exist/i,
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});

test("a customer cannot start a call or read call tables", async () => {
  await assert.rejects(
    () => asCustomer("select * from public.nextvo_call_start(null)"),
    /Administrator access required/i,
  );

  const sessions = await asCustomer<{ id: string }>("select id from public.nextvo_call_sessions");
  assert.equal(sessions.length, 0, "no session may be visible");
  const turns = await asCustomer<{ id: number }>("select id from public.nextvo_call_turns");
  assert.equal(turns.length, 0);
});

test("a conversation id belonging to another admin is not joined to the call", async () => {
  // The id is treated as absent rather than refused, so guessing one neither attaches the
  // call to that conversation nor confirms that it exists.
  await closeAnyOpenCall();
  const [conv] = await h.raw<{ id: string }>(
    `insert into public.nextvo_zenitsu_conversations (admin_id, title) values ($1, 'theirs') returning id`,
    [ADMIN_B],
  );
  const [session] = await asAdmin<{ id: string; conversation_id: string | null }>(
    "select * from public.nextvo_call_start($1)",
    [conv.id],
  );
  assert.equal(session.conversation_id, null);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [session.id]);
});

test("the transcript returns the whole call in order", async () => {
  await closeAnyOpenCall();
  const id = await startCall();
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','question one','browser',1)", [id]);
  // Only a service-role connection may record an answer as server-produced; that is what
  // the turn route uses when it stores Zenitsu's own reply.
  await h.as("service_role", null, "select * from public.nextvo_call_add_turn($1,'zenitsu','answer one','server',3)", [
    id,
  ]);
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','question two','typed',5)", [id]);

  const rows = await asAdmin<{ seq: number; role: string; content: string; origin: string }>(
    "select * from public.nextvo_call_transcript($1)",
    [id],
  );
  assert.deepEqual(
    rows.map((row) => [row.seq, row.role, row.content, row.origin]),
    [
      [1, "owner", "question one", "browser"],
      [2, "zenitsu", "answer one", "server"],
      [3, "owner", "question two", "typed"],
    ],
  );
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [id]);
});
