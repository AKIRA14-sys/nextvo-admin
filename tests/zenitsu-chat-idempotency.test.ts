import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { chatTurnDecision, isMissingKeyColumn, isUniqueViolation } from "../src/lib/server/zenitsu/chat-idempotency";

/**
 * Chat-turn idempotency (master brief §1.9): a network retry must not duplicate the
 * owner's message or pay for a second answer.
 *
 * The decision matrix and the two error classifications are pure and tested directly.
 * The route and the screen are tested as source contracts — the paths that decide
 * *whether* duplication happens (claim before model, replay before converse, key
 * reuse on retry) are exactly the ones readable from the source, and the database
 * constraint itself is proven in tests/sql/db-zenitsu-chat-idempotency.test.ts.
 */

const CLAIMED = { id: 7, conversation_id: "e1000000-0000-4000-8000-000000000001" };
const REPLY = { content: "The answer.", provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" };

test("no stored question means a fresh send", () => {
  assert.deepEqual(chatTurnDecision(null, null), { kind: "fresh" });
});

test("a stored question with a real answer replays that answer", () => {
  const decision = chatTurnDecision(CLAIMED, REPLY);
  assert.equal(decision.kind, "replay");
  assert.equal(decision.kind === "replay" ? decision.reply.content : null, "The answer.");
});

test("a stored question with no answer yet answers without re-inserting the question", () => {
  assert.deepEqual(chatTurnDecision(CLAIMED, null), { kind: "answer" });
});

test("a stored FAILED reply is never replayed as an answer", () => {
  // provider null = failed stored reply. Same rule loadRecentTurns uses to keep
  // failed turns out of the prompt: it stays on screen, it is not an answer.
  const decision = chatTurnDecision(CLAIMED, { ...REPLY, provider: null });
  assert.equal(decision.kind, "answer");
});

test("only catalog codes for a missing column disable idempotency", () => {
  assert.ok(isMissingKeyColumn({ code: "42703", message: 'column "client_message_id" does not exist' }));
  assert.ok(isMissingKeyColumn({ code: "42P01", message: 'relation "public.nextvo_zenitsu_messages" does not exist' }));
  assert.ok(isMissingKeyColumn({ message: 'column "client_message_id" of relation "x" does not exist' }));
  // Everything else is a real error and must not be swallowed by the fallback.
  assert.ok(!isMissingKeyColumn({ code: "50000", message: "connection refused" }));
  assert.ok(!isMissingKeyColumn({ code: "42501", message: "permission denied" }));
  assert.ok(!isMissingKeyColumn(null));
});

test("unique violations are recognised by code and by message", () => {
  assert.ok(isUniqueViolation({ code: "23505", message: "duplicate key value violates unique constraint" }));
  assert.ok(
    isUniqueViolation({
      message: 'duplicate key value violates unique constraint "nextvo_zenitsu_messages_client_key_idx"',
    }),
  );
  assert.ok(!isUniqueViolation({ code: "23502", message: "null value" }));
  assert.ok(!isUniqueViolation(null));
});

// ---------------------------------------------------------------------------------------
// Route source contracts
// ---------------------------------------------------------------------------------------

const route = readFileSync("src/app/api/zenitsu/chat/route.ts", "utf8");

test("the route accepts a client message key", () => {
  assert.ok(route.includes("client_message_id: z.string().uuid().optional()"));
});

test("the keyed claim runs before the model, and a stored answer short-circuits it", () => {
  const claimAt = route.indexOf('.eq("client_message_id", clientMessageId)');
  const converseAt = route.indexOf("await converse({");
  const replayReturnAt = route.indexOf("return replayResponse({");
  const settingsAt = route.indexOf("loadZenitsuSettings(supabase as never)");

  assert.ok(claimAt > 0, "keyed claim missing");
  assert.ok(claimAt < settingsAt, "claim must run before settings/history work");
  assert.ok(replayReturnAt > claimAt && replayReturnAt < converseAt, "replay must return before any model call");
});

test("the question is claimed before the model runs, not persisted only after it", () => {
  const claimInsertAt = route.indexOf("Claim the key before the model runs");
  assert.ok(claimInsertAt > 0, "early claim block missing");
  const converseAt = route.indexOf("await converse({");
  assert.ok(claimInsertAt < converseAt, "claim must precede the model call");
  // The early claim carries the key; persistExchange honours an already-stored question.
  assert.ok(route.includes("client_message_id: clientMessageId"));
  assert.ok(route.includes("if (!options?.userStored)"));
});

test("a missing key column degrades instead of failing the send", () => {
  assert.ok(route.includes("isMissingKeyColumn(claimError)"));
  assert.ok(route.includes("idempotency unavailable"));
  // Degradation keeps the send working: the claim error path does not return an error
  // response, it falls through to today's behaviour.
  const missingBlock = route.slice(
    route.indexOf("isMissingKeyColumn(claimError)"),
    route.indexOf("} else if (claimError)"),
  );
  assert.ok(!missingBlock.includes("return json"), "missing column must not fail the request");
});

test("replays are marked as replays in both response shapes", () => {
  assert.ok(route.includes("replayed: true"));
  // The NDJSON replay is a single authoritative done event — no synthetic deltas.
  const replayAt = route.indexOf("function replayResponse");
  const replayBlock = route.slice(replayAt, route.indexOf("async function persistExchange", replayAt));
  assert.ok(replayBlock.includes('type: "done"'), "the replay must be a done event");
  assert.ok(replayBlock.includes("replayed: true"), "the replay must be marked");
  assert.ok(!replayBlock.includes('type: "delta"'), "a replay must not synthesise deltas");
  // Its reporting fields sit after `type: "done"` in the source, like the live event's.
  const doneAt = replayBlock.indexOf('type: "done"');
  const fields = replayBlock.slice(doneAt, replayBlock.indexOf("tool_results", doneAt));
  assert.ok(fields.includes("fallbackUsed") && fields.includes("requested"));
});

test("the stream path threads the claim state through to persistence", () => {
  assert.ok(route.includes("userStored: userAlreadyStored"));
  assert.ok(route.includes("userStored: args.userStored"));
  assert.ok(route.includes("clientMessageId: keyAvailable ? clientMessageId : null"));
});

// ---------------------------------------------------------------------------------------
// Screen source contracts
// ---------------------------------------------------------------------------------------

const screen = readFileSync("src/app/(admin)/zenitsu/page.tsx", "utf8");

test("every send carries a key, generated per logical send", () => {
  assert.ok(screen.includes("clientMessageId = options?.clientMessageId ?? crypto.randomUUID()"));
  assert.ok(screen.includes("client_message_id: clientMessageId"));
  // The key rides the optimistic bubble so a retry of THIS send can find it.
  assert.ok(screen.includes('{ role: "user", content: message, clientMessageId }'));
});

test("retry reuses the key only for an incomplete send; a finished exchange re-asks fresh", () => {
  const retryAt = screen.indexOf("const retryLast");
  const retryBlock = screen.slice(retryAt, screen.indexOf("}, [turns, sending, send])", retryAt));
  assert.ok(retryBlock.includes("const completed = turns"), "completion check missing");
  assert.ok(
    retryBlock.includes("clientMessageId: completed ? undefined : lastUser.clientMessageId"),
    "retry must reuse the key only when the send never completed",
  );
});

test("history-loaded bubbles never carry a key, so deliberate re-asks stay new questions", () => {
  // The history mapper builds turns from server fields; clientMessageId is not one of
  // them, and the type comment says so — asserted here as a source contract.
  assert.ok(!screen.includes("clientMessageId: message.clientMessageId"));
  const turnType = screen.slice(screen.indexOf("type Turn = {"), screen.indexOf("type ToolResult"));
  assert.match(turnType, /Never populated from/);
});
