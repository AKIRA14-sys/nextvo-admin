import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 8 verification against a real Postgres.
 *
 * Call history is the most sensitive data this system holds: verbatim sentences the owner
 * spoke about money, suppliers and mistakes. The requirement is isolation, and isolation
 * is only real if it survives a guessed id, a direct table read, and a second admin with
 * the same role.
 *
 * Every test here is an attempt to see something that is not mine.
 */

let h: Harness;
const ADMIN = "d0000000-0000-4000-8000-000000000001";
const ADMIN_B = "d0000000-0000-4000-8000-000000000002";
const CUSTOMER = "d0000000-0000-4000-8000-000000000003";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string) => h.as<T>("authenticated", CUSTOMER, sql, [], {});

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'a@nextvo.test'), ($2,'b@nextvo.test'), ($3,'c@nextvo.test')`,
    [ADMIN, ADMIN_B, CUSTOMER],
  );
});

after(async () => {
  await h?.close();
});

async function closeAll(admin: string = ADMIN) {
  await h.raw(
    `update public.nextvo_call_sessions set ended_at = now(), status = 'ended' where admin_id = $1 and ended_at is null`,
    [admin],
  );
}

/** A finished call with a known transcript. */
async function seedCall(admin: string, lines: string[]): Promise<string> {
  await h.raw(
    `update public.nextvo_call_sessions set ended_at = now(), status = 'ended' where admin_id = $1 and ended_at is null`,
    [admin],
  );
  const [session] = await h.as<{ id: string }>(
    "authenticated",
    admin,
    "select * from public.nextvo_call_start(null)",
    [],
    ADMIN_CLAIMS,
  );
  for (const [index, line] of lines.entries()) {
    await h.as(
      "authenticated",
      admin,
      "select * from public.nextvo_call_add_turn($1, $2, $3, 'browser', $4)",
      [session.id, index % 2 === 0 ? "owner" : "zenitsu", line, index * 2],
      ADMIN_CLAIMS,
    );
  }
  await h.as("authenticated", admin, "select * from public.nextvo_call_end($1,'owner')", [session.id], ADMIN_CLAIMS);
  return session.id;
}

// -------------------------------------------------------------------------------------
// Isolation: every path to another admin's transcript
// -------------------------------------------------------------------------------------

test("history returns only this admin's calls", async () => {
  await seedCall(ADMIN, ["my private question"]);
  await seedCall(ADMIN_B, ["the other admin's question"]);

  const mine = await asAdmin<{ id: string; opening_line: string }>(
    "select * from public.nextvo_call_history(null, 100, 0)",
  );
  const openingLines = mine.map((row) => row.opening_line);
  assert.ok(openingLines.includes("my private question"));
  assert.ok(!openingLines.includes("the other admin's question"), "another admin's call must not appear");
});

test("the sessions table itself is row-filtered", async () => {
  // Not just the function: a direct select must also come back scoped.
  const rows = await asAdmin<{ admin_id: string }>("select admin_id from public.nextvo_call_sessions");
  assert.ok(rows.length > 0);
  assert.ok(
    rows.every((row) => row.admin_id === ADMIN),
    "RLS must filter the table, not only the RPC",
  );
});

test("the turns table is row-filtered through its session", async () => {
  const rows = await asAdmin<{ content: string }>("select content from public.nextvo_call_turns");
  assert.ok(rows.every((row) => !row.content.includes("the other admin's question")));
});

test("a guessed session id yields the same answer as a nonexistent one", async () => {
  const theirs = await seedCall(ADMIN_B, ["secret"]);
  const missing = "d0000000-0000-4000-8000-0000000000ff";

  const [a] = await asAdmin<{ n: number }>("select count(*)::int as n from public.nextvo_call_transcript($1)", [
    theirs,
  ]);
  const [b] = await asAdmin<{ n: number }>("select count(*)::int as n from public.nextvo_call_transcript($1)", [
    missing,
  ]);
  assert.equal(a.n, 0);
  assert.equal(b.n, 0, "indistinguishable, so an id cannot be confirmed to exist by probing");

  await assert.rejects(() => asAdmin("select public.nextvo_call_export($1)", [theirs]), /does not exist/i);
  await assert.rejects(() => asAdmin("select public.nextvo_call_export($1)", [missing]), /does not exist/i);
});

test("a customer sees no calls at all", async () => {
  const sessions = await asCustomer<{ id: string }>("select id from public.nextvo_call_sessions");
  assert.equal(sessions.length, 0);
  const turns = await asCustomer<{ id: number }>("select id from public.nextvo_call_turns");
  assert.equal(turns.length, 0);
  await assert.rejects(
    () => asCustomer("select * from public.nextvo_call_history(null,10,0)"),
    /permission denied|Administrator/i,
  );
});

// -------------------------------------------------------------------------------------
// The record cannot be falsified
// -------------------------------------------------------------------------------------

test("a client cannot rewrite when a call started, or who made it", async () => {
  const id = await seedCall(ADMIN, ["timestamps matter"]);

  // This is the bug Stage 8 found: the original grant was table-wide, so any signed-in
  // client could move started_at or reassign admin_id and quietly rewrite history.
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_sessions set started_at = now() - interval '1 year' where id = $1", [id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_sessions set admin_id = $2 where id = $1", [id, ADMIN_B]),
    /permission denied/i,
  );
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_sessions set status = 'active' where id = $1", [id]),
    /permission denied/i,
  );
});

test("the owner can still write the note, which is the one human-authored field", async () => {
  const id = await seedCall(ADMIN, ["note test"]);
  await asAdmin("update public.nextvo_call_sessions set note = 'called about the blender delay' where id = $1", [id]);
  const [row] = await asAdmin<{ note: string }>("select note from public.nextvo_call_sessions where id = $1", [id]);
  assert.equal(row.note, "called about the blender delay");
});

test("a note cannot be used as a document store", async () => {
  const id = await seedCall(ADMIN, ["note limit"]);
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_sessions set note = $2 where id = $1", [id, "x".repeat(1001)]),
    /check constraint|violates/i,
  );
});

test("turns remain append-only", async () => {
  const id = await seedCall(ADMIN, ["immutable"]);
  await assert.rejects(
    () => asAdmin("update public.nextvo_call_turns set content = 'edited' where session_id = $1", [id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => asAdmin("delete from public.nextvo_call_turns where session_id = $1", [id]),
    /permission denied/i,
  );
});

// -------------------------------------------------------------------------------------
// History: paging and search
// -------------------------------------------------------------------------------------

test("history is newest first and paged", async () => {
  const first = await seedCall(ADMIN, ["older call"]);
  const second = await seedCall(ADMIN, ["newer call"]);

  const page = await asAdmin<{ id: string }>("select * from public.nextvo_call_history(null, 1, 0)");
  assert.equal(page.length, 1, "the limit is honoured");
  assert.equal(page[0].id, second, "newest first");

  const nextPage = await asAdmin<{ id: string }>("select * from public.nextvo_call_history(null, 1, 1)");
  assert.notEqual(nextPage[0].id, page[0].id, "the offset moves");
  assert.ok([first, second].includes(nextPage[0].id));
});

test("search finds a call by what was said in it", async () => {
  // The real question is "which call did we discuss the blender supplier", not "which call
  // has this title" — calls have no title.
  const id = await seedCall(ADMIN, ["the blender supplier is late again", "noted"]);
  const rows = await asAdmin<{ id: string }>("select * from public.nextvo_call_history($1, 50, 0)", ["blender"]);
  assert.ok(rows.some((row) => row.id === id));
});

test("search is scoped, so it cannot be used to find another admin's call", async () => {
  await seedCall(ADMIN_B, ["blender supplier on their side"]);
  const rows = await asAdmin<{ id: string; opening_line: string }>(
    "select * from public.nextvo_call_history($1, 50, 0)",
    ["blender"],
  );
  assert.ok(rows.every((row) => !String(row.opening_line ?? "").includes("their side")));
});

test("history reports the turn count and opening line", async () => {
  await seedCall(ADMIN, ["first line", "reply", "second question"]);
  const [row] = await asAdmin<{ turn_count: number; opening_line: string }>(
    "select * from public.nextvo_call_history(null, 1, 0)",
  );
  assert.equal(Number(row.turn_count), 3);
  assert.equal(row.opening_line, "first line");
});

test("an empty query returns everything rather than nothing", async () => {
  // A blank search box must not look like an account with no history.
  const all = await asAdmin<{ id: string }>("select * from public.nextvo_call_history(null, 100, 0)");
  const blank = await asAdmin<{ id: string }>("select * from public.nextvo_call_history('   ', 100, 0)");
  assert.equal(blank.length, all.length);
});

// -------------------------------------------------------------------------------------
// Abandoned sessions
// -------------------------------------------------------------------------------------

test("a crashed call is swept instead of blocking every future call", async () => {
  // Simulate a session left open 40 minutes ago — a laptop that slept mid-call.
  await h.raw(
    `update public.nextvo_call_sessions set ended_at = null, status = 'active',
       started_at = now() - interval '40 minutes'
     where admin_id = $1 and ended_at is null`,
    [ADMIN],
  );
  const [open] = await h.raw<{ id: string }>(
    "select id from public.nextvo_call_sessions where admin_id = $1 and ended_at is null limit 1",
    [ADMIN],
  );
  if (!open) {
    const [created] = await h.raw<{ id: string }>(
      `insert into public.nextvo_call_sessions (admin_id, status, started_at)
       values ($1, 'active', now() - interval '40 minutes') returning id`,
      [ADMIN],
    );
    assert.ok(created.id);
  }

  const [swept] = await asAdmin<{ nextvo_call_sweep_abandoned: number }>(
    "select public.nextvo_call_sweep_abandoned(20) as nextvo_call_sweep_abandoned",
  );
  assert.ok(Number(swept.nextvo_call_sweep_abandoned) >= 1);

  // And a new call can now start.
  const newCall = await asAdmin<{ id: string }>("select * from public.nextvo_call_start(null)");
  assert.ok(newCall[0].id);
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [newCall[0].id]);
});

test("the sweep leaves a recent open call alone", async () => {
  await closeAll();
  const live = await asAdmin<{ id: string }>("select * from public.nextvo_call_start(null)");
  const [swept] = await asAdmin<{ nextvo_call_sweep_abandoned: number }>(
    "select public.nextvo_call_sweep_abandoned(20) as nextvo_call_sweep_abandoned",
  );
  assert.equal(Number(swept.nextvo_call_sweep_abandoned), 0, "a call in progress must not be swept");

  const [row] = await asAdmin<{ ended_at: string | null }>(
    "select ended_at from public.nextvo_call_sessions where id = $1",
    [live[0].id],
  );
  assert.equal(row.ended_at, null, "still live");
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [live[0].id]);
});

test("the sweep never touches another admin's calls", async () => {
  await h.raw(`update public.nextvo_call_sessions set ended_at = null where admin_id = $1`, [ADMIN_B]);
  await h.raw(`update public.nextvo_call_sessions set started_at = now() - interval '40 minutes' where admin_id = $1`, [
    ADMIN_B,
  ]);
  await asAdmin("select public.nextvo_call_sweep_abandoned(20)");

  const rows = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_call_sessions where admin_id = $1 and ended_at is null",
    [ADMIN_B],
  );
  assert.ok(rows[0].n > 0, "another admin's sessions are theirs to clean up");
});

// -------------------------------------------------------------------------------------
// Export
// -------------------------------------------------------------------------------------

test("an export carries the whole call and its provenance", async () => {
  const id = await seedCall(ADMIN, ["question one", "answer one"]);
  const [row] = await asAdmin<{ nextvo_call_export: Record<string, unknown> }>(
    "select public.nextvo_call_export($1) as nextvo_call_export",
    [id],
  );

  const payload = row.nextvo_call_export;
  assert.ok(payload.session);
  const turns = payload.turns as unknown[];
  assert.equal(turns.length, 2);
  assert.equal(payload.timezone, "Africa/Lagos");

  // The export must explain its own origins, because it outlives the screen that did.
  const provenance = payload.provenance as Record<string, string>;
  assert.match(provenance.browser, /not independently verified/i);
  assert.match(provenance.server, /not speech transcribed/i);
});

test("an export cannot be used to read another admin's call", async () => {
  const theirs = await seedCall(ADMIN_B, ["private"]);
  await assert.rejects(() => asAdmin("select public.nextvo_call_export($1)", [theirs]), /does not exist/i);
});

test("a customer cannot export anything", async () => {
  const mine = await seedCall(ADMIN, ["mine"]);
  await assert.rejects(
    () => asCustomer(`select public.nextvo_call_export('${mine}')`),
    /permission denied|Administrator/i,
  );
});
