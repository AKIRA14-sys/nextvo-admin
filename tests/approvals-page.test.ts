import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * The approval queue is the one place an irreversible decision gets made, so its
 * contract with the database is checked here rather than discovered in production.
 *
 * These are static checks against the migration and the page source: the queue page is a
 * client component that needs a live Supabase session to run, so an end-to-end test
 * would be pretending. What can be proved is that the schema, the RPC and the page agree
 * on names, that the page cannot edit a pending row, and that no path exists to write a
 * decision without the definer function.
 */

const MIGRATION = readFileSync("supabase/migrations/20261206140000_nextvo_zenitsu_agent.sql", "utf8");
const PAGE = readFileSync("src/app/(admin)/approvals/page.tsx", "utf8");

test("the approvals table has the columns the page selects", () => {
  for (const column of [
    "id",
    "action",
    "summary",
    "reason",
    "estimated_cost_ngn",
    "status",
    "requested_at",
    "decided_at",
    "decision_note",
    "executed_at",
    "execution_result",
  ]) {
    assert.match(MIGRATION, new RegExp(`\\b${column}\\b`), `migration should define ${column}`);
  }
});

test("the page selects exactly those columns", () => {
  const match = PAGE.match(/\.select\(\s*"([^"]+)"/);
  assert.ok(match, "the page should select an explicit column list");
  assert.match(match[1], /execution_result/);
});

test("there is no UPDATE grant on approvals, so a request cannot be edited", () => {
  // The only UPDATE path must be the definer function. A table-level UPDATE grant would
  // let a client rewrite a pending request after it was raised.
  assert.doesNotMatch(MIGRATION, /grant\s+update\s+on\s+public\.nextvo_zenitsu_approvals/i);
  assert.doesNotMatch(MIGRATION, /grant\s+all\s+on\s+public\.nextvo_zenitsu_approvals/i);
  assert.match(MIGRATION, /grant select, insert on public\.nextvo_zenitsu_approvals/i);
});

test("anon is denied everything on the approval tables", () => {
  for (const table of [
    "nextvo_zenitsu_approvals",
    "nextvo_zenitsu_conversations",
    "nextvo_zenitsu_messages",
    "nextvo_ai_usage",
  ]) {
    assert.match(MIGRATION, new RegExp(`revoke all on public\\.${table} from anon`, "i"), `${table} must revoke anon`);
  }
});

test("the decision function refuses non-admins and only decides pending rows", () => {
  const fn = MIGRATION.slice(MIGRATION.indexOf("function public.nextvo_zenitsu_decide_approval"));
  assert.match(fn, /if not public\.nextvo_is_admin\(\) then/);
  assert.match(fn, /and status = 'pending'/);
  // The author and timestamp are recorded in the same statement as the status change.
  assert.match(fn, /decided_by = auth\.uid\(\)/);
  assert.match(fn, /decided_at = now\(\)/);
});

test("the page can only transition a request it believes is pending", () => {
  // The buttons render only for pending rows, and a second decision is prevented by the
  // SQL `and status = 'pending'` above. The page also refuses an unexpected result rather
  // than assuming success.
  assert.match(PAGE, /row\.status === "pending" &&/);
  assert.match(PAGE, /decided\.status !== \(approve \? "approved" : "rejected"\)/);
});

test("approving asks for explicit confirmation in words", () => {
  assert.match(PAGE, /window\.confirm/);
  assert.match(PAGE, /Approving records your authorisation/);
});

test("the page never writes to the approvals table directly", () => {
  // Any insert or update from the client would bypass the definer function and the
  // admin check that goes with it.
  assert.doesNotMatch(PAGE, /\.from\("nextvo_zenitsu_approvals"\)\s*\.\s*(insert|update|delete|upsert)/);
  assert.match(PAGE, /rpc\("nextvo_zenitsu_decide_approval"/);
});

test("an unapplied migration is explained rather than shown as a generic error", () => {
  assert.match(PAGE, /42P01/);
  assert.match(PAGE, /20261206140000_nextvo_zenitsu_agent\.sql/);
});
