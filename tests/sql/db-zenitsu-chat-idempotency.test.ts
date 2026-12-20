import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * The idempotency constraint itself (master brief §1.9), against real Postgres.
 *
 * The route's decisions are unit-tested in tests/zenitsu-chat-idempotency.test.ts;
 * what only a database can prove is that the unique index actually rejects the
 * duplicate, that it stays out of the way everywhere else, and that RLS keeps the
 * key column inside the owner's own conversations.
 */

let h: Harness;

const ADMIN_A = "11111111-1111-4111-8111-111111111111";
const ADMIN_B = "22222222-2222-4222-8222-222222222222";

const asAdmin = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_A, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);

before(async () => {
  h = await createHarness();
  await h.raw(`insert into auth.users (id, email) values ($1, 'owner@nextvo.test'), ($2, 'second@nextvo.test')`, [
    ADMIN_A,
    ADMIN_B,
  ]);
});

after(async () => {
  await h?.close();
});

async function newConversation(adminId: string): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.nextvo_zenitsu_conversations (admin_id, title) values ($1, 'idem') returning id`,
    [adminId],
  );
  return row.id;
}

test("the key column and its partial unique index exist", async () => {
  const [col] = await h.raw<{ exists: boolean }>(
    `select exists (
       select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'nextvo_zenitsu_messages'
         and column_name = 'client_message_id'
     ) as exists`,
  );
  assert.equal(col.exists, true, "client_message_id missing — migration not applied by the harness");

  const [idx] = await h.raw<{ indexdef: string }>(
    `select indexdef from pg_indexes
     where schemaname = 'public' and indexname = 'nextvo_zenitsu_messages_client_key_idx'`,
  );
  assert.ok(idx, "unique index missing");
  assert.match(idx.indexdef, /unique/i);
  assert.match(idx.indexdef, /conversation_id, client_message_id/);
  // Postgres reprints the predicate upper-cased; the partial scope is the point.
  assert.match(idx.indexdef, /where \(client_message_id is not null\)/i);
});

test("the same key twice in one conversation is refused by the database", async () => {
  const conversationId = await newConversation(ADMIN_A);
  const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  await asAdmin(
    `insert into public.nextvo_zenitsu_messages (conversation_id, role, content, client_message_id)
     values ($1, 'user', 'first try', $2)`,
    [conversationId, key],
  );

  await assert.rejects(
    asAdmin(
      `insert into public.nextvo_zenitsu_messages (conversation_id, role, content, client_message_id)
       values ($1, 'user', 'retry that must not duplicate', $2)`,
      [conversationId, key],
    ),
    /duplicate key|unique constraint|23505/i,
    "the retry inserted a second copy of the message",
  );

  const [count] = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_messages
     where conversation_id = $1 and client_message_id = $2`,
    [conversationId, key],
  );
  assert.equal(count.n, 1, "exactly one row may carry a given key");
});

test("the same key in a different conversation is a different send", async () => {
  const first = await newConversation(ADMIN_A);
  const second = await newConversation(ADMIN_A);
  const key = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  await asAdmin(
    `insert into public.nextvo_zenitsu_messages (conversation_id, role, content, client_message_id)
     values ($1, 'user', 'hello', $2)`,
    [first, key],
  );
  // Client uuids are globally unique, so this only happens if a key is deliberately
  // reused across conversations — the index is per-conversation by design and allows it.
  await asAdmin(
    `insert into public.nextvo_zenitsu_messages (conversation_id, role, content, client_message_id)
     values ($1, 'user', 'hello again', $2)`,
    [second, key],
  );

  const [count] = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_messages where client_message_id = $1`,
    [key],
  );
  assert.equal(count.n, 2);
});

test("unkeyed messages are unaffected — duplicates without a key still store", async () => {
  const conversationId = await newConversation(ADMIN_A);
  await asAdmin(
    `insert into public.nextvo_zenitsu_messages (conversation_id, role, content) values ($1, 'user', 'no key')`,
    [conversationId],
  );
  await asAdmin(
    `insert into public.nextvo_zenitsu_messages (conversation_id, role, content) values ($1, 'user', 'no key')`,
    [conversationId],
  );

  const [count] = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_messages where conversation_id = $1 and client_message_id is null`,
    [conversationId],
  );
  assert.equal(count.n, 2, "the partial index must ignore rows without a key");
});

test("another admin cannot claim a key inside someone else's conversation", async () => {
  const conversationId = await newConversation(ADMIN_A);
  // Direct insert as Admin B violates the conversation-ownership policy: the key
  // column changes nothing about who may write where.
  await assert.rejects(
    asAdminB(
      `insert into public.nextvo_zenitsu_messages (conversation_id, role, content, client_message_id)
       values ($1, 'user', 'intrusion', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')`,
      [conversationId],
    ),
    /row-level security|permission denied|42501/i,
  );
});
