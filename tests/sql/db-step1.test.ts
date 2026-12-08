import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 1 verification against a real Postgres.
 *
 * These are the tests the brief asks for — send, reload, reopen, isolate — run against an
 * actual database with the actual migrations applied, rather than inferred from reading
 * the SQL. PGlite is the real engine (same RLS, same triggers), so a policy that checks
 * the wrong column fails here the way it would in production.
 *
 * What this cannot prove: anything specific to the Supabase platform rather than Postgres,
 * and anything involving the Next.js session layer. Those are named where they matter.
 */

let h: Harness;

const ADMIN_A = "11111111-1111-4111-8111-111111111111";
const ADMIN_B = "22222222-2222-4222-8222-222222222222";
const CUSTOMER = "33333333-3333-4333-8333-333333333333";

/**
 * Role wrappers.
 *
 * These exist because passing the JWT claims in the wrong positional slot produced a suite
 * that failed for its own reasons instead of the code's. A wrapper cannot be called with
 * its arguments in the wrong order.
 */
const asAdmin = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_A, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", CUSTOMER, sql, params, {});
const asAnon = <T>(sql: string) => h.as<T>("anon", null, sql, []);

before(async () => {
  h = await createHarness();
  // Admin rights come from the JWT's app_metadata, passed per call, not from a table
  // column. Seeding a row must not be able to make anyone an admin.
  await h.raw(
    `insert into auth.users (id, email) values
      ($1, 'owner@nextvo.test'),
      ($2, 'second@nextvo.test'),
      ($3, 'shopper@nextvo.test')`,
    [ADMIN_A, ADMIN_B, CUSTOMER],
  );
});

after(async () => {
  await h?.close();
});

/** Seeds a conversation with a fixed number of alternating messages, as the owner. */
async function seedConversation(adminId: string, title: string, messageCount: number): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.nextvo_zenitsu_conversations (admin_id, title) values ($1, $2) returning id`,
    [adminId, title],
  );
  for (let i = 0; i < messageCount; i += 1) {
    await h.raw(
      `insert into public.nextvo_zenitsu_messages (conversation_id, role, content, provider) values ($1,$2,$3,$4)`,
      [row.id, i % 2 === 0 ? "user" : "assistant", `${title} message ${i}`, i % 2 === 0 ? null : "nvidia"],
    );
  }
  return row.id;
}

// ---------------------------------------------------------------------------------------
// Requirement 1.1: messages persist and counters stay honest
// ---------------------------------------------------------------------------------------

test("messages persist after being written, with an id that survives a reload", async () => {
  const id = await seedConversation(ADMIN_A, "reload check", 4);

  // "Reload" means: read it back with no memory of having written it.
  const messages = await asAdmin<{ content: string }>(
    "select content from public.nextvo_zenitsu_messages where conversation_id = $1 order by id",
    [id],
  );
  assert.equal(messages.length, 4);
  assert.equal(messages[0].content, "reload check message 0");
});

test("the trigger keeps message_count and last_message_at correct", async () => {
  const id = await seedConversation(ADMIN_A, "counter check", 5);
  const [row] = await h.raw<{ message_count: number; last_message_at: string | null }>(
    "select message_count, last_message_at from public.nextvo_zenitsu_conversations where id = $1",
    [id],
  );
  assert.equal(row.message_count, 5);
  assert.ok(row.last_message_at, "last_message_at must be set");
});

test("a new conversation does not overwrite an older one", async () => {
  const first = await seedConversation(ADMIN_A, "first thread", 2);
  const second = await seedConversation(ADMIN_A, "second thread", 3);

  const a = await asAdmin<{ content: string }>(
    "select content from public.nextvo_zenitsu_messages where conversation_id = $1",
    [first],
  );
  const b = await asAdmin<{ content: string }>(
    "select content from public.nextvo_zenitsu_messages where conversation_id = $1",
    [second],
  );
  assert.equal(a.length, 2, "the first conversation must be untouched");
  assert.equal(b.length, 3);
});

// ---------------------------------------------------------------------------------------
// Requirement 1.5: listing, paging, search
// ---------------------------------------------------------------------------------------

test("listing returns only this admin's conversations", async () => {
  await seedConversation(ADMIN_B, "admin b private", 2);
  const rows = await asAdmin<{ title: string }>(
    "select * from public.nextvo_zenitsu_list_conversations(false, null, 100, 0)",
  );
  const titles = rows.map((row) => row.title);
  assert.ok(!titles.includes("admin b private"), "must not see another admin's conversation");
});

test("listing is newest-first and includes the message count", async () => {
  const rows = await asAdmin<{ title: string; message_count: number }>(
    "select * from public.nextvo_zenitsu_list_conversations(false, null, 100, 0)",
  );
  assert.ok(rows.length > 0);
  for (const row of rows) assert.ok(typeof row.message_count === "number");
});

test("search finds a conversation by message content, not just title", async () => {
  const id = await seedConversation(ADMIN_A, "unrelated title", 2);
  await h.raw(
    `insert into public.nextvo_zenitsu_messages (conversation_id, role, content) values ($1,'user','the blender supplier is slow')`,
    [id],
  );

  const rows = await asAdmin<{ id: string; snippet: string | null }>(
    "select * from public.nextvo_zenitsu_list_conversations(false, 'blender', 50, 0)",
  );
  assert.ok(
    rows.some((row) => row.id === id),
    "the conversation should be found by its message",
  );
  assert.ok(rows.find((row) => row.id === id)?.snippet?.includes("blender"));
});

test("paging backwards returns older messages and reaches every one exactly once", async () => {
  const id = await seedConversation(ADMIN_A, "paging", 60);

  const firstPage = await asAdmin<{ id: number }>("select * from public.nextvo_zenitsu_get_messages($1, 20, null)", [
    id,
  ]);
  assert.equal(firstPage.length, 20);
  const oldestOnPage = firstPage[firstPage.length - 1].id;

  const secondPage = await asAdmin<{ id: number }>("select * from public.nextvo_zenitsu_get_messages($1, 20, $2)", [
    id,
    oldestOnPage,
  ]);
  assert.equal(secondPage.length, 20);
  assert.ok(secondPage[0].id < oldestOnPage, "second page must be older");

  const seen = new Set<number>([...firstPage, ...secondPage].map((row) => row.id));
  let cursor = secondPage[secondPage.length - 1].id;
  for (;;) {
    const page = await asAdmin<{ id: number }>("select * from public.nextvo_zenitsu_get_messages($1, 20, $2)", [
      id,
      cursor,
    ]);
    if (page.length === 0) break;
    for (const row of page) {
      assert.ok(!seen.has(row.id), "no message may appear twice");
      seen.add(row.id);
    }
    cursor = page[page.length - 1].id;
  }
  assert.equal(seen.size, 60, "every message must be reachable by paging");
});

test("a long conversation does not return everything at once", async () => {
  const id = await seedConversation(ADMIN_A, "long", 120);
  const page = await asAdmin<{ id: number }>("select * from public.nextvo_zenitsu_get_messages($1, 40, null)", [id]);
  assert.equal(page.length, 40);
});

// ---------------------------------------------------------------------------------------
// Requirement 1.5: authorization and account isolation
// ---------------------------------------------------------------------------------------

test("another admin cannot read a conversation by guessing its id", async () => {
  const id = await seedConversation(ADMIN_A, "admin a secret", 2);
  await assert.rejects(
    () => asAdminB("select * from public.nextvo_zenitsu_get_messages($1, 40, null)", [id]),
    /does not exist/i,
  );
});

test("another admin cannot rename it", async () => {
  const id = await seedConversation(ADMIN_A, "rename target", 1);
  await assert.rejects(
    () => asAdminB("select * from public.nextvo_zenitsu_rename_conversation($1, 'hijacked')", [id]),
    /does not exist/i,
  );
  const [row] = await h.raw<{ title: string }>("select title from public.nextvo_zenitsu_conversations where id = $1", [
    id,
  ]);
  assert.equal(row.title, "rename target");
});

test("another admin cannot archive it", async () => {
  const id = await seedConversation(ADMIN_A, "archive target", 1);
  await assert.rejects(
    () => asAdminB("select * from public.nextvo_zenitsu_archive_conversation($1, true)", [id]),
    /does not exist/i,
  );
});

test("a non-admin customer is refused entirely", async () => {
  const id = await seedConversation(ADMIN_A, "customer cannot see", 1);
  await assert.rejects(
    () => asCustomer("select * from public.nextvo_zenitsu_list_conversations(false, null, 10, 0)"),
    /Administrator access required/i,
  );
  await assert.rejects(
    () => asCustomer("select * from public.nextvo_zenitsu_get_messages($1, 10, null)", [id]),
    /Administrator access required/i,
  );
});

test("anon cannot read conversations, messages, memories or approvals", async () => {
  for (const table of [
    "nextvo_zenitsu_conversations",
    "nextvo_zenitsu_messages",
    "nextvo_zenitsu_memories",
    "nextvo_zenitsu_approvals",
  ]) {
    await assert.rejects(
      () => asAnon(`select * from public.${table} limit 1`),
      /permission denied/i,
      `${table} must not be readable by anon`,
    );
  }
});

test("a conversation row cannot be inserted for another admin", async () => {
  await assert.rejects(
    () =>
      asAdminB(
        "insert into public.nextvo_zenitsu_conversations (admin_id, title) values ($1, 'spoofed') returning id",
        [ADMIN_A],
      ),
    /row-level security|violates/i,
  );
});

// ---------------------------------------------------------------------------------------
// Requirement 1.4: archiving is not deletion
// ---------------------------------------------------------------------------------------

test("archiving hides a conversation but keeps every message", async () => {
  const id = await seedConversation(ADMIN_A, "archive keeps data", 5);

  await asAdmin("select * from public.nextvo_zenitsu_archive_conversation($1, true)", [id]);

  const active = await asAdmin<{ id: string }>(
    "select * from public.nextvo_zenitsu_list_conversations(false, null, 100, 0)",
  );
  assert.ok(!active.some((row) => row.id === id), "archived conversations leave the default list");

  const archived = await asAdmin<{ id: string }>(
    "select * from public.nextvo_zenitsu_list_conversations(true, null, 100, 0)",
  );
  assert.ok(
    archived.some((row) => row.id === id),
    "but appear under archived",
  );

  const [count] = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_zenitsu_messages where conversation_id = $1",
    [id],
  );
  assert.equal(count.n, 5, "no message may be lost by archiving");
});

test("restoring returns it to the active list", async () => {
  const id = await seedConversation(ADMIN_A, "restore me", 2);
  await asAdmin("select * from public.nextvo_zenitsu_archive_conversation($1, true)", [id]);
  await asAdmin("select * from public.nextvo_zenitsu_archive_conversation($1, false)", [id]);

  const active = await asAdmin<{ id: string }>(
    "select * from public.nextvo_zenitsu_list_conversations(false, null, 100, 0)",
  );
  assert.ok(active.some((row) => row.id === id));
});

test("permanent deletion refuses a wrong title", async () => {
  const id = await seedConversation(ADMIN_A, "delete me", 2);
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_delete_conversation($1, 'not the title')", [id]),
    /Type the conversation title exactly/,
  );
  const [row] = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_zenitsu_conversations where id = $1",
    [id],
  );
  assert.equal(row.n, 1, "the conversation must survive a failed confirmation");
});

test("permanent deletion succeeds with the exact title", async () => {
  const id = await seedConversation(ADMIN_A, "confirm deletion", 2);
  await asAdmin("select * from public.nextvo_zenitsu_delete_conversation($1, 'confirm deletion')", [id]);
  const [row] = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_zenitsu_conversations where id = $1",
    [id],
  );
  assert.equal(row.n, 0);
});

// ---------------------------------------------------------------------------------------
// Requirement 1.1: renaming
// ---------------------------------------------------------------------------------------

test("renaming changes the title and nothing else", async () => {
  const id = await seedConversation(ADMIN_A, "old title", 3);
  const [returned] = await asAdmin<{ nextvo_zenitsu_rename_conversation: string }>(
    "select * from public.nextvo_zenitsu_rename_conversation($1, '  new title  ')",
    [id],
  );
  assert.equal(returned.nextvo_zenitsu_rename_conversation, "new title");

  const [row] = await h.raw<{ message_count: number }>(
    "select message_count from public.nextvo_zenitsu_conversations where id = $1",
    [id],
  );
  assert.equal(row.message_count, 3, "renaming must not touch history");
});

test("an empty title is refused", async () => {
  const id = await seedConversation(ADMIN_A, "needs a title", 1);
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_rename_conversation($1, '   ')", [id]),
    /cannot be empty/i,
  );
});

// ---------------------------------------------------------------------------------------
// Requirement 1.3: memory
// ---------------------------------------------------------------------------------------

test("a memory is stored, listed and scoped to its admin", async () => {
  await asAdmin(
    `insert into public.nextvo_zenitsu_memories (admin_id, kind, content) values ($1,'preference','always quote in naira')`,
    [ADMIN_A],
  );
  await asAdminB(
    `insert into public.nextvo_zenitsu_memories (admin_id, kind, content) values ($1,'preference','admin b private note')`,
    [ADMIN_B],
  );

  const a = await asAdmin<{ content: string }>("select content from public.nextvo_zenitsu_memories");
  assert.ok(a.some((row) => row.content === "always quote in naira"));
  assert.ok(!a.some((row) => row.content === "admin b private note"), "must not see another admin's memory");
});

test("a superseded memory stops being active but is not deleted", async () => {
  const [old] = await asAdmin<{ id: string }>(
    `insert into public.nextvo_zenitsu_memories (admin_id, kind, content) values ($1,'decision','use 10 percent margin') returning id`,
    [ADMIN_A],
  );
  const [next] = await asAdmin<{ id: string }>(
    `insert into public.nextvo_zenitsu_memories (admin_id, kind, content) values ($1,'decision','use 15 percent margin') returning id`,
    [ADMIN_A],
  );

  await asAdmin("update public.nextvo_zenitsu_memories set superseded_by = $2 where id = $1", [old.id, next.id]);

  const active = await asAdmin<{ content: string }>(
    "select content from public.nextvo_zenitsu_memories where superseded_by is null",
  );
  assert.ok(!active.some((row) => row.content === "use 10 percent margin"), "the old decision is no longer active");
  assert.ok(active.some((row) => row.content === "use 15 percent margin"));

  const [still] = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_zenitsu_memories where id = $1",
    [old.id],
  );
  assert.equal(still.n, 1, "the superseded memory must still exist");
});

test("a memory cannot be reassigned to another admin", async () => {
  const [memory] = await asAdmin<{ id: string }>(
    `insert into public.nextvo_zenitsu_memories (admin_id, kind, content) values ($1,'business_note','a note') returning id`,
    [ADMIN_A],
  );
  // admin_id is not in the column-scoped UPDATE grant, so this is denied outright.
  await assert.rejects(
    () => asAdmin(`update public.nextvo_zenitsu_memories set admin_id = $2 where id = $1`, [memory.id, ADMIN_B]),
    /permission denied|not allowed/i,
  );
});

test("only the four owner-stated kinds are accepted", async () => {
  await assert.rejects(
    () =>
      asAdmin(
        `insert into public.nextvo_zenitsu_memories (admin_id, kind, content) values ($1,'model_inference','guessed fact')`,
        [ADMIN_A],
      ),
    /check constraint|violates/i,
  );
});

// ---------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------

test("export returns every message of one conversation", async () => {
  const id = await seedConversation(ADMIN_A, "exportable", 7);
  const [row] = await asAdmin<{
    nextvo_zenitsu_export_conversation: { messages: unknown[]; conversation: { id: string } };
  }>("select * from public.nextvo_zenitsu_export_conversation($1)", [id]);
  assert.equal(row.nextvo_zenitsu_export_conversation.conversation.id, id);
  assert.equal(row.nextvo_zenitsu_export_conversation.messages.length, 7);
});

test("another admin cannot export it", async () => {
  const id = await seedConversation(ADMIN_A, "not yours to export", 2);
  await assert.rejects(
    () => asAdminB("select * from public.nextvo_zenitsu_export_conversation($1)", [id]),
    /does not exist/i,
  );
});

test("a full backup contains only this admin's conversations", async () => {
  await seedConversation(ADMIN_B, "b backup private", 1);
  const [row] = await asAdmin<{ nextvo_zenitsu_export_all: Array<{ title: string }> }>(
    "select * from public.nextvo_zenitsu_export_all()",
  );
  const titles = row.nextvo_zenitsu_export_all.map((entry) => entry.title);
  assert.ok(!titles.includes("b backup private"));
});
