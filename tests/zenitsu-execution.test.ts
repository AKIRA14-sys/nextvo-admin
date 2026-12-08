import assert from "node:assert/strict";
import test from "node:test";
import { describeExecutionState, recordExecution, resolveExecutionMode } from "../src/lib/server/zenitsu/execution";
import type { ExecutionRecord } from "../src/lib/server/zenitsu/execution";

/**
 * STEP 3 — the execution engine, in TypeScript.
 *
 * The SQL tests prove the database enforces exactly-once execution and an append-only
 * audit. These prove the layer above it refuses the cases the database cannot see, and
 * that the wording an owner reads never claims more than happened.
 */

const silent = { error: () => {} };

type Row = Record<string, unknown> | null;

/**
 * A minimal Supabase-shaped stub. TEST FIXTURE: it exists so the engine's branching can
 * be exercised without a network, and is never reachable from production code.
 */
function stubClient(options: {
  /** The action the registry lookup should answer for. */
  action?: string;
  registry?: Record<string, { execution_mode: string; description: string }> | null;
  registryError?: { message: string };
  approval?: Row;
  rpcResult?: { data: unknown; error: { message: string } | null };
}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    rpcCalls,
    client: {
      from(table: string) {
        const builder = {
          select: () => builder,
          eq: () => builder,
          maybeSingle: () => {
            if (table === "nextvo_zenitsu_action_registry") {
              if (options.registryError) return Promise.resolve({ data: null, error: options.registryError });
              if (options.registry === null) return Promise.resolve({ data: null, error: null });
              const action = options.action ?? (options.approval?.action as string | undefined);
              const entry = action ? options.registry?.[action] : undefined;
              return Promise.resolve({ data: entry ? { ...entry } : null, error: null });
            }
            return Promise.resolve({ data: options.approval ?? null, error: null });
          },
        };
        return builder;
      },
      rpc(name: string, args: Record<string, unknown>) {
        rpcCalls.push({ name, args });
        return Promise.resolve(options.rpcResult ?? { data: null, error: null });
      },
    },
  };
}

// -------------------------------------------------------------------------------------
// Execution mode resolution
// -------------------------------------------------------------------------------------

test("a registered manual action resolves to manual", async () => {
  const { client } = stubClient({
    action: "supplier_purchase",
    registry: { supplier_purchase: { execution_mode: "manual", description: "Do it outside" } },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mode = await resolveExecutionMode(client as any, "supplier_purchase", silent);
  assert.equal(mode.mode, "manual");
  assert.equal(mode.description, "Do it outside");
});

test("an action missing from the registry is unregistered, never assumed manual", async () => {
  const { client } = stubClient({ action: "launch_a_rocket", registry: {} });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mode = await resolveExecutionMode(client as any, "launch_a_rocket", silent);
  assert.equal(mode.mode, "unregistered");
});

test("an unreadable registry authorises nothing", async () => {
  const { client } = stubClient({ action: "send_payment", registryError: { message: "connection reset" } });
  // A registry that cannot be read must not default to "manual, go ahead".
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mode = await resolveExecutionMode(client as any, "send_payment", silent);
  assert.equal(mode.mode, "unregistered");
});

// -------------------------------------------------------------------------------------
// Recording execution
// -------------------------------------------------------------------------------------

const approvedRow = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  action: "supplier_purchase",
  summary: "Order blenders",
  status: "approved",
  executed_at: null,
  execution_result: null,
};

test("an unregistered action cannot be recorded as done", async () => {
  const { client, rpcCalls } = stubClient({ registry: {}, approval: approvedRow });
  const outcome = await recordExecution(client as never, {
    id: approvedRow.id,
    result: "did it",
    logger: silent,
  });
  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok);
  assert.equal(outcome.kind, "unregistered");
  assert.equal(rpcCalls.length, 0, "must not reach the database at all");
});

test("an empty record is refused before any query", async () => {
  const { client, rpcCalls } = stubClient({ registry: {}, approval: approvedRow });
  const outcome = await recordExecution(client as never, { id: approvedRow.id, result: "   ", logger: silent });
  assert.equal(outcome.ok, false);
  assert.equal(rpcCalls.length, 0);
});

test("a pending request cannot be recorded as carried out", async () => {
  const { client, rpcCalls } = stubClient({
    registry: { supplier_purchase: { execution_mode: "manual", description: "" } },
    approval: { ...approvedRow, status: "pending" },
  });
  const outcome = await recordExecution(client as never, { id: approvedRow.id, result: "did it", logger: silent });
  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok);
  assert.equal(outcome.kind, "not-approved");
  assert.equal(rpcCalls.length, 0);
});

test("an already-executed request is refused, and the original is untouched", async () => {
  const { client, rpcCalls } = stubClient({
    registry: { supplier_purchase: { execution_mode: "manual", description: "" } },
    approval: { ...approvedRow, executed_at: "2026-12-05T10:00:00Z", execution_result: "first record" },
  });
  const outcome = await recordExecution(client as never, {
    id: approvedRow.id,
    result: "second story",
    logger: silent,
  });
  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok);
  assert.equal(outcome.kind, "already-executed");
  assert.equal(rpcCalls.length, 0, "the database is never asked to overwrite");
});

test("a race that loses reaches the client as a refusal, not a success", async () => {
  // The database function is the arbiter: if another tab won, its exception surfaces here.
  const { client } = stubClient({
    registry: { supplier_purchase: { execution_mode: "manual", description: "" } },
    approval: approvedRow,
    rpcResult: {
      data: null,
      error: { message: "Only an approved request that has not yet been carried out can be recorded as done." },
    },
  });
  const outcome = await recordExecution(client as never, { id: approvedRow.id, result: "did it", logger: silent });
  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok);
  assert.equal(outcome.kind, "already-executed");
});

// -------------------------------------------------------------------------------------
// Wording: the part an owner actually reads
// -------------------------------------------------------------------------------------

const base: ExecutionRecord = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  action: "supplier_purchase",
  summary: "Order blenders",
  status: "pending",
  execution_mode: "manual",
  description: "",
  executed_at: null,
  execution_result: null,
};

test("pending, approved and executed each read as different states", () => {
  const pending = describeExecutionState(base);
  assert.match(pending, /Awaiting your decision/);
  assert.match(pending, /Nothing has been carried out/);

  const approved = describeExecutionState({ ...base, status: "approved" });
  assert.match(approved, /not yet carried out/);
  assert.match(approved, /Perform it outside this system/);

  const done = describeExecutionState({
    ...base,
    status: "approved",
    executed_at: "2026-12-05T10:00:00Z",
    execution_result: "Paid",
  });
  assert.match(done, /Carried out 2026-12-05/);
  assert.match(done, /Recorded by you/, "a human's assertion must not be presented as the system's work");
});

test("an automatic action that has not run is never described as done", () => {
  const text = describeExecutionState({ ...base, status: "approved", execution_mode: "automatic" });
  assert.match(text, /has not carried this out yet/);
});

test("a rejected or expired request says nothing happened", () => {
  assert.match(describeExecutionState({ ...base, status: "rejected" }), /Nothing was carried out/);
  assert.match(describeExecutionState({ ...base, status: "expired" }), /Nothing changed/);
});

test("an unregistered action is described as impossible, not as pending", () => {
  const text = describeExecutionState({ ...base, status: "approved", execution_mode: "unregistered" });
  assert.match(text, /cannot be carried out here/);
});
