import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { deriveTitle, isUuid, loadRecentTurns, CONTEXT_TURN_LIMIT } from "../src/lib/server/zenitsu/history";
import { memoryPromptBlock, MEMORY_KINDS } from "../src/lib/server/zenitsu/memory";
import { HISTORY_TURN_LIMIT } from "../src/lib/server/zenitsu/conversation";

/**
 * Step 1 verification.
 *
 * The bug being fixed: history came from the browser, so a reload started Zenitsu from
 * nothing even though every message was already in Postgres. These tests pin the fix —
 * that history is read from the database, owned by the admin, and never trusted from the
 * client — plus the memory rules that keep model guesses out of permanent storage.
 */

const MIGRATION = readFileSync("supabase/migrations/20261207090000_nextvo_zenitsu_history_memory.sql", "utf8");
const CHAT_ROUTE = readFileSync("src/app/api/zenitsu/chat/route.ts", "utf8");
const PAGE = readFileSync("src/app/(admin)/zenitsu/page.tsx", "utf8");

// ---------------------------------------------------------------------------------------
// The regression itself: history must come from the database
// ---------------------------------------------------------------------------------------

test("the chat request body has no history field", () => {
  // Accepting a transcript from the browser is what caused the amnesia: the page held it
  // in React state, so a refresh sent nothing. It is also a way to author the model's
  // memory of its own prior answers.
  const schema = CHAT_ROUTE.slice(CHAT_ROUTE.indexOf("const bodySchema"), CHAT_ROUTE.indexOf("const bodySchema") + 700);
  assert.doesNotMatch(schema, /history\s*:/);
});

test("the chat route reads history through the database loader", () => {
  assert.match(CHAT_ROUTE, /loadRecentTurns\(/);
  assert.match(CHAT_ROUTE, /from "@\/lib\/server\/zenitsu\/history"/);
});

test("a history read failure degrades instead of failing the turn", () => {
  // Losing context is bad; returning a 500 after the owner typed a question is worse.
  assert.match(CHAT_ROUTE, /history unavailable/);
});

test("continuing a conversation verifies ownership before spending a provider call", () => {
  assert.match(CHAT_ROUTE, /eq\("admin_id", user\.id\)/);
  assert.match(CHAT_ROUTE, /That conversation does not exist/);
});

test("a guessed conversation id gets 404, not another admin's transcript", () => {
  const block = CHAT_ROUTE.slice(CHAT_ROUTE.indexOf("else {"));
  assert.match(block, /404/);
});

// ---------------------------------------------------------------------------------------
// Reading history back
// ---------------------------------------------------------------------------------------

function stubMessages(rows: Array<Partial<{ id: number; role: string; content: string; provider: string | null }>>) {
  const calls: Array<{ table: string; limit?: number }> = [];
  return {
    calls,
    client: {
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            order: () => ({
              limit: async (limit: number) => {
                calls.push({ table, limit });
                return { data: rows, error: null };
              },
            }),
          }),
        }),
      }),
    } as never,
  };
}

test("stored turns come back oldest first, ready for the prompt", async () => {
  // The query fetches newest-first for the index; the loader reverses it.
  const stub = stubMessages([
    { id: 3, role: "assistant", content: "three", provider: "nvidia" },
    { id: 2, role: "user", content: "two", provider: null },
    { id: 1, role: "user", content: "one", provider: null },
  ]);
  const turns = await loadRecentTurns(stub.client, "2f0c9e8a-1b2c-4d5e-8f90-a1b2c3d4e5f6");
  assert.deepEqual(
    turns.map((turn) => turn.content),
    ["one", "two", "three"],
  );
});

test("a failed assistant turn is kept on screen but never replays into the prompt", async () => {
  // A failed reply is stored with no provider. Replaying "I could not reach the server"
  // teaches the model to be unhelpful.
  const stub = stubMessages([
    { id: 4, role: "assistant", content: "Zenitsu is not configured.", provider: null },
    { id: 3, role: "user", content: "how did today go", provider: null },
  ]);
  const turns = await loadRecentTurns(stub.client, "2f0c9e8a-1b2c-4d5e-8f90-a1b2c3d4e5f6");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].content, "how did today go");
});

test("the context window is bounded, so a long thread cannot crowd out the instructions", async () => {
  const many = Array.from({ length: 40 }, (_, index) => ({
    id: 100 - index,
    role: index % 2 ? "assistant" : "user",
    content: `turn ${100 - index}`,
    provider: index % 2 ? "nvidia" : null,
  }));
  const stub = stubMessages(many);
  const turns = await loadRecentTurns(stub.client, "2f0c9e8a-1b2c-4d5e-8f90-a1b2c3d4e5f6");
  assert.ok(turns.length <= CONTEXT_TURN_LIMIT, `got ${turns.length}`);
  // The loader asks the database for only what it needs.
  assert.equal(stub.calls[0].limit, CONTEXT_TURN_LIMIT);
});

test("the loader and the conversation agree on the window size", () => {
  // Two constants that must not drift apart: the loader fetches this many, the prompt
  // includes this many. If they differ, turns are fetched and then silently dropped.
  assert.equal(CONTEXT_TURN_LIMIT, HISTORY_TURN_LIMIT);
});

test("a bad conversation id is rejected without a query", async () => {
  const stub = stubMessages([]);
  assert.deepEqual(await loadRecentTurns(stub.client, "not-a-uuid"), []);
  assert.equal(stub.calls.length, 0);
});

test("isUuid accepts a real id and rejects near misses", () => {
  assert.equal(isUuid("2f0c9e8a-1b2c-4d5e-8f90-a1b2c3d4e5f6"), true);
  for (const bad of ["", "2f0c9e8a", "2f0c9e8a-1b2c-4d5e-8f90", "'; drop table x; --", null, 42]) {
    assert.equal(isUuid(bad), false, String(bad));
  }
});

test("an unreadable history throws rather than looking like a new chat", async () => {
  const failing = {
    from: () => ({
      select: () => ({
        eq: () => ({ order: () => ({ limit: async () => ({ data: null, error: { message: "rls" } }) }) }),
      }),
    }),
  } as never;
  await assert.rejects(() => loadRecentTurns(failing, "2f0c9e8a-1b2c-4d5e-8f90-a1b2c3d4e5f6"), /Could not read/);
});

// ---------------------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------------------

test("a title is derived from the first message", () => {
  assert.equal(deriveTitle("How did today go?"), "How did today go?");
});

test("a long first message is truncated on a word boundary", () => {
  const title = deriveTitle("Please tell me everything about the orders that came in today and what needs attention");
  assert.ok(title.length <= 71, `length ${title.length}`);
  assert.ok(title.endsWith("…"));
  // Not cut mid-word: the character before the ellipsis is a letter.
  assert.match(title, /[a-zA-Z]…$/);
});

test("whitespace collapses and an empty message still yields a title", () => {
  assert.equal(deriveTitle("  too    many\nspaces  "), "too many spaces");
  assert.equal(deriveTitle("   "), "New conversation");
});

// ---------------------------------------------------------------------------------------
// Memory: model guesses must not become business facts
// ---------------------------------------------------------------------------------------

test("memory has no kind for anything the model inferred", () => {
  // All four kinds are things the owner stated or decided. A "fact" kind would let an
  // inference become permanent.
  assert.deepEqual([...MEMORY_KINDS], ["preference", "decision", "pending_task", "business_note"]);
});

test("the memory block says plainly that memories are not verified records", () => {
  const block = memoryPromptBlock([
    {
      id: "2f0c9e8a-1b2c-4d5e-8f90-a1b2c3d4e5f6",
      kind: "preference",
      content: "Always quote prices in naira",
      confidence: 0.8,
      source_conversation_id: null,
      created_at: "2026-12-07T09:00:00.000Z",
    },
  ]);
  assert.match(block, /NOT verified business records/);
  assert.match(block, /current data wins/);
  assert.match(block, /Always quote prices in naira/);
});

test("no memories means no block at all, not an empty heading", () => {
  assert.equal(memoryPromptBlock([]), "");
});

test("memory is inserted after the rules and before the transcript", () => {
  // Order matters: rules first, then what the owner said before, then this thread.
  const conversation = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");
  const systemIdx = conversation.indexOf("ZENITSU_SYSTEM_PROMPT");
  const memoryIdx = conversation.indexOf("memoryBlock");
  assert.ok(systemIdx < memoryIdx, "memory must follow the system prompt");
});

// ---------------------------------------------------------------------------------------
// Migration safety (requirement 1.4: do not erase history)
// ---------------------------------------------------------------------------------------

test("the migration contains no destructive statement", () => {
  // Only executable lines count: the header comment names these words on purpose, to say
  // they are absent.
  const executable = MIGRATION.split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .toLowerCase();

  for (const forbidden of ["drop table", "truncate", "drop column"]) {
    assert.doesNotMatch(executable, new RegExp(forbidden), `must not contain "${forbidden}"`);
  }
});

test("the only DELETE is inside the explicit, unwired delete function", () => {
  // Requirement 1.4 permits permanent deletion when an administrator explicitly asks for
  // it with confirmation. What must not exist is a DELETE on any automatic path: no
  // trigger, no archive routine, no migration-time cleanup.
  const executable = MIGRATION.split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const deletes = executable.match(/delete\s+from/gi) ?? [];
  assert.equal(deletes.length, 1, "exactly one DELETE should exist");

  const deleteFn = executable.slice(executable.indexOf("function public.nextvo_zenitsu_delete_conversation"));
  const fnBody = deleteFn.slice(0, deleteFn.indexOf("$$;"));
  assert.match(fnBody, /delete from/i, "the DELETE must be inside the delete function");
  assert.match(fnBody, /p_confirm_title/, "and guarded by the title confirmation");

  // The trigger that maintains counters must never delete anything.
  const trigger = executable.slice(executable.indexOf("function public.nextvo_zenitsu_touch_conversation"));
  const triggerBody = trigger.slice(0, trigger.indexOf("$$;"));
  assert.doesNotMatch(triggerBody, /delete/i);
});

test("archiving is a nullable timestamp, not a status or a delete", () => {
  // `add column if not exists archived_at timestamptz` — allow any whitespace, since the
  // column is part of one multi-column ALTER.
  assert.match(MIGRATION, /archived_at\s+timestamptz/i);
  // A boolean *parameter* is correct (the caller says which way to go); what must not
  // exist is a boolean *column* holding archive state.
  assert.doesNotMatch(MIGRATION, /add column[^;]*archived\s+boolean/i);
  assert.doesNotMatch(MIGRATION, /archived\s+boolean\s+not null/i);
  // Null means active: there is no "archived" enum value to migrate later, and restore is
  // simply writing null back.
  assert.match(MIGRATION, /set archived_at = v_value/);
  assert.match(MIGRATION, /v_value timestamptz := case when p_archived then now\(\) else null end/);
});

test("bulk deletion of conversations is not exposed anywhere in the UI", () => {
  // Requirement 1.4: permanent deletion needs an explicit action with confirmation.
  // The function exists with a title-typing guard, but no UI calls it.
  assert.doesNotMatch(PAGE, /delete_conversation/);
  assert.doesNotMatch(PAGE, /method:\s*"DELETE"/);
});

test("the delete function requires the exact title, not a boolean", () => {
  const fn = MIGRATION.slice(MIGRATION.indexOf("function public.nextvo_zenitsu_delete_conversation"));
  assert.match(fn, /p_confirm_title/);
  assert.match(fn, /Type the conversation title exactly/);
});

test("every conversation function checks ownership, not just admin rights", () => {
  // A conversation id must never be sufficient authority on its own.
  const functions = MIGRATION.split("create or replace function");
  const scoped = functions.filter((body) => /p_id uuid|p_conversation_id uuid/.test(body));
  assert.ok(scoped.length >= 4, `expected several scoped functions, found ${scoped.length}`);
  for (const body of scoped) {
    assert.match(body, /admin_id = auth\.uid\(\)/, "a scoped function must check admin_id");
  }
});

test("memory is admin-only and cannot be reassigned", () => {
  assert.match(MIGRATION, /revoke all on public\.nextvo_zenitsu_memories from anon/);
  // admin_id is absent from the UPDATE grant, so a memory cannot be moved to another admin.
  const grant = MIGRATION.match(/grant update \(([^)]+)\) on public\.nextvo_zenitsu_memories/);
  assert.ok(grant, "there should be a column-scoped update grant");
  assert.doesNotMatch(grant[1], /admin_id/);
});

// ---------------------------------------------------------------------------------------
// The interface must actually offer what the stage requires
// ---------------------------------------------------------------------------------------

test("the UI offers search, rename, archive, restore and export", () => {
  for (const capability of ["Search conversations", "Rename", "Archive", "Restore", "/export"]) {
    assert.ok(PAGE.includes(capability), `the UI should offer ${capability}`);
  }
});

test("a new conversation starts empty instead of overwriting the open one", () => {
  const startNew = PAGE.slice(PAGE.indexOf("function startNew"), PAGE.indexOf("function startNew") + 400);
  assert.match(startNew, /setConversationId\(null\)/);
  assert.match(startNew, /setTurns\(\[\]\)/);
  // Crucially it does not delete anything.
  assert.doesNotMatch(startNew, /fetch\(/);
});

test("opening a conversation loads it from the API, not from local state", () => {
  assert.match(PAGE, /\/api\/zenitsu\/conversations\/\$\{id\}/);
});

test("long conversations page backwards rather than loading everything", () => {
  assert.match(PAGE, /before=\$\{oldestId\}/);
  assert.match(PAGE, /Load earlier messages/);
});
