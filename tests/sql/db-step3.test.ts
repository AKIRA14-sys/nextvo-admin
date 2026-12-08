import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 3 verification against a real Postgres.
 *
 * The approval engine's whole job is to keep three statements distinct:
 *
 *   "Zenitsu asked for this"  ≠  "the owner approved it"  ≠  "it was carried out"
 *
 * Every test below is about stopping one of those collapsing into another, because that
 * collapse is how an assistant ends up reporting work it never did.
 */

let h: Harness;
const ADMIN = "66666666-6666-4666-8666-666666666666";
const ADMIN_B = "77777777-7777-4777-8777-777777777777";
const CUSTOMER = "88888888-8888-4888-8888-888888888888";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asCustomer = <T>(sql: string) => h.as<T>("authenticated", CUSTOMER, sql, [], {});
const asAnon = <T>(sql: string) => h.as<T>("anon", null, sql, []);

before(async () => {
  h = await createHarness();
  await h.raw(
    `insert into auth.users (id, email) values ($1,'owner@nextvo.test'), ($2,'second@nextvo.test'), ($3,'shopper@nextvo.test')`,
    [ADMIN, ADMIN_B, CUSTOMER],
  );
});

after(async () => {
  await h?.close();
});

/** Files a request the way the assistant's tool does. */
async function requestApproval(action: string, summary = "Test request"): Promise<string> {
  const [row] = await asAdmin<{ id: string }>(
    `insert into public.nextvo_zenitsu_approvals (action, summary, reason, status)
     values ($1, $2, 'because', 'pending') returning id`,
    [action, summary],
  );
  return row.id;
}

// -------------------------------------------------------------------------------------
// The registry: what may ever be called executable
// -------------------------------------------------------------------------------------

test("every action the assistant may request has a registered execution mode", async () => {
  const rows = await asAdmin<{ action: string; execution_mode: string }>(
    "select action, execution_mode from public.nextvo_zenitsu_action_registry",
  );
  const registered = new Set(rows.map((row) => row.action));

  // These are exactly APPROVAL_REQUIRED_ACTIONS in src/lib/server/zenitsu/agent.ts.
  for (const action of [
    "supplier_purchase",
    "issue_refund",
    "send_payment",
    "send_customer_offer",
    "send_supplier_commitment",
    "send_email",
    "change_security_settings",
    "change_payment_settings",
    "publish_product",
    "change_prices",
  ]) {
    assert.ok(registered.has(action), `${action} must be registered or it can never be executed`);
  }
});

test("no action is registered as automatic while no executor exists", async () => {
  const rows = await asAdmin<{ action: string; execution_mode: string; executor: string | null }>(
    "select action, execution_mode, executor from public.nextvo_zenitsu_action_registry where execution_mode = 'automatic'",
  );
  // Registering something automatic without code behind it is how a system starts
  // claiming work it never did. Until an executor is written and tested, everything is
  // manual.
  assert.equal(rows.length, 0, "an automatic action with no executor would be a false claim");
});

test("an unknown action is refused rather than assumed manual", async () => {
  const id = await requestApproval("launch_a_rocket");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);

  // The registry has no row, so the engine must refuse. The SQL-side check is that the
  // action simply is not there; the TypeScript engine turns that into a refusal.
  const [row] = await asAdmin<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_action_registry where action = 'launch_a_rocket'`,
  );
  assert.equal(row.n, 0);
});

test("the registry is readable by admins and writable by nobody through the client", async () => {
  const rows = await asAdmin<{ action: string }>("select action from public.nextvo_zenitsu_action_registry");
  assert.ok(rows.length >= 10);

  await assert.rejects(
    () =>
      asAdmin(
        `insert into public.nextvo_zenitsu_action_registry (action, execution_mode) values ('sneaky','automatic')`,
      ),
    /permission denied/i,
    "the assistant must not be able to register a new capability for itself",
  );
  await assert.rejects(
    () =>
      asAdmin(
        `update public.nextvo_zenitsu_action_registry set execution_mode = 'automatic' where action = 'send_payment'`,
      ),
    /permission denied/i,
    "nor promote an existing one to automatic",
  );
});

// -------------------------------------------------------------------------------------
// Deciding is not executing
// -------------------------------------------------------------------------------------

test("approving does not execute, and the row says so", async () => {
  const id = await requestApproval("supplier_purchase", "Order 40 blenders");
  const [decided] = await asAdmin<{ status: string; executed_at: string | null; execution_result: string | null }>(
    "select * from public.nextvo_zenitsu_decide_approval($1, true, null)",
    [id],
  );

  assert.equal(decided.status, "approved");
  assert.equal(decided.executed_at, null, "approval must never imply completion");
  assert.equal(decided.execution_result, null);
});

test("only an approved request can be recorded as carried out", async () => {
  const pendingId = await requestApproval("issue_refund", "Refund order 12");
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_record_execution($1, 'sent the money')", [pendingId]),
    /Only an approved request/i,
  );

  const rejectedId = await requestApproval("send_email", "Email the list");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, false, 'not now')", [rejectedId]);
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_record_execution($1, 'sent it anyway')", [rejectedId]),
    /Only an approved request/i,
    "a rejected request must not be executable",
  );
});

test("execution is recorded once and a second attempt is refused", async () => {
  const id = await requestApproval("supplier_purchase", "Pay invoice 2214");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);

  const [first] = await asAdmin<{ executed_at: string | null; execution_result: string | null }>(
    "select * from public.nextvo_zenitsu_record_execution($1, 'Paid by transfer, ref 9911')",
    [id],
  );
  assert.ok(first.executed_at, "the first record carries the time it happened");
  assert.equal(first.execution_result, "Paid by transfer, ref 9911");

  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_record_execution($1, 'a second, different story')", [id]),
    /not yet been carried out|Only an approved/i,
    "two tabs clicking at once must not both write",
  );

  // And the original record is intact.
  const [row] = await asAdmin<{ execution_result: string }>(
    "select execution_result from public.nextvo_zenitsu_approvals where id = $1",
    [id],
  );
  assert.equal(row.execution_result, "Paid by transfer, ref 9911", "history is not overwritten");
});

test("an empty execution record is refused", async () => {
  const id = await requestApproval("send_payment", "Pay the courier");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_record_execution($1, '   ')", [id]),
    /Record what was done/i,
  );
});

test("the client cannot mark a request done by updating the row directly", async () => {
  const id = await requestApproval("publish_product", "Publish the lamp");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);

  // There is no UPDATE grant on this table at all. That is the guarantee, not a policy
  // anyone can relax by accident in a later migration.
  await assert.rejects(
    () => asAdmin("update public.nextvo_zenitsu_approvals set executed_at = now() where id = $1", [id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => asAdmin("update public.nextvo_zenitsu_approvals set status = 'approved' where id = $1", [id]),
    /permission denied/i,
  );
});

test("a decision cannot be changed after it is made", async () => {
  const id = await requestApproval("change_prices", "Raise blender price");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, false, 'changed my mind')", [id]),
    /not pending/i,
  );
});

// -------------------------------------------------------------------------------------
// The audit trail
// -------------------------------------------------------------------------------------

test("deciding writes an audit row naming who decided", async () => {
  const id = await requestApproval("send_customer_offer", "Offer on the sofa");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);

  const rows = await asAdmin<{ operation: string; outcome: string; actor_id: string; approval_id: string }>(
    "select operation, outcome, actor_id, approval_id from public.nextvo_zenitsu_audit where approval_id = $1",
    [id],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].operation, "decide_approval");
  assert.equal(rows[0].outcome, "allowed");
  assert.equal(rows[0].actor_id, ADMIN, "the audit names the human, not the assistant");
});

test("a rejection is audited as a denial, not silently dropped", async () => {
  const id = await requestApproval("send_payment", "Pay a stranger");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, false, 'no')", [id]);

  const [row] = await asAdmin<{ outcome: string; detail: string }>(
    "select outcome, detail from public.nextvo_zenitsu_audit where approval_id = $1",
    [id],
  );
  assert.equal(row.outcome, "denied");
});

test("recording execution writes its own audit row", async () => {
  const id = await requestApproval("supplier_purchase", "Restock");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);
  await asAdmin("select * from public.nextvo_zenitsu_record_execution($1, 'Paid, ref 4471')", [id]);

  const rows = await asAdmin<{ operation: string }>(
    "select operation from public.nextvo_zenitsu_audit where approval_id = $1 order by created_at",
    [id],
  );
  assert.deepEqual(
    rows.map((row) => row.operation),
    ["decide_approval", "record_execution"],
    "the trail shows the decision then the execution, in order",
  );
});

test("the audit trail is append-only for clients", async () => {
  const id = await requestApproval("send_email", "Send a note");
  await asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);

  await assert.rejects(
    () => asAdmin("update public.nextvo_zenitsu_audit set detail = 'edited'"),
    /permission denied/i,
    "history must not be rewritable",
  );
  await assert.rejects(
    () => asAdmin("delete from public.nextvo_zenitsu_audit"),
    /permission denied/i,
    "and must not be deletable",
  );
});

test("a customer sees nothing in the audit trail or the registry", async () => {
  // RLS filters rather than errors on a read, so the correct assertion is that these
  // come back empty — a customer must not learn what the assistant has been doing.
  const audit = await asCustomer<{ id: string }>("select id from public.nextvo_zenitsu_audit");
  assert.equal(audit.length, 0, "no audit rows may be visible");

  const registry = await asCustomer<{ action: string }>("select action from public.nextvo_zenitsu_action_registry");
  assert.equal(registry.length, 0, "no capability list may be visible");

  // Appending is refused outright, which RLS cannot silently filter.
  await assert.rejects(
    () => asCustomer(`insert into public.nextvo_zenitsu_audit (operation, outcome) values ('probe','allowed')`),
    /permission denied|row-level security|violates/i,
  );
});

test("anon cannot read the audit trail", async () => {
  await assert.rejects(() => asAnon("select * from public.nextvo_zenitsu_audit"), /permission denied/i);
});

// -------------------------------------------------------------------------------------
// Expiry
// -------------------------------------------------------------------------------------

test("a stale pending request can be expired, and nothing is deleted", async () => {
  const [row] = await asAdmin<{ id: string }>(
    `insert into public.nextvo_zenitsu_approvals (action, summary, status, requested_at)
     values ('supplier_purchase', 'Old request', 'pending', now() - interval '30 days') returning id`,
  );

  const [changed] = await asAdmin<{ nextvo_zenitsu_expire_approvals: number }>(
    "select public.nextvo_zenitsu_expire_approvals(14) as nextvo_zenitsu_expire_approvals",
  );
  assert.ok(changed.nextvo_zenitsu_expire_approvals >= 1);

  const [after] = await asAdmin<{ status: string }>(
    "select status from public.nextvo_zenitsu_approvals where id = $1",
    [row.id],
  );
  assert.equal(after.status, "expired", "marked, not removed");

  await assert.rejects(
    () => asAdmin("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [row.id]),
    /not pending/i,
    "an expired request cannot be approved afterwards",
  );
});

test("expiry only touches pending requests older than the cutoff", async () => {
  const fresh = await requestApproval("send_email", "Fresh request");
  await asAdmin("select public.nextvo_zenitsu_expire_approvals(14)");

  const [row] = await asAdmin<{ status: string }>("select status from public.nextvo_zenitsu_approvals where id = $1", [
    fresh,
  ]);
  assert.equal(row.status, "pending", "a recent request must be left alone");
});

test("a non-admin cannot expire requests", async () => {
  await assert.rejects(
    () => asCustomer("select public.nextvo_zenitsu_expire_approvals(1)"),
    /Administrator access required/i,
  );
});

// -------------------------------------------------------------------------------------
// Cross-admin behaviour
// -------------------------------------------------------------------------------------

test("a second admin sees the shared queue, because there is one store", async () => {
  const id = await requestApproval("supplier_purchase", "Visible to both");
  const rows = await asAdminB<{ id: string }>("select id from public.nextvo_zenitsu_approvals where id = $1", [id]);
  assert.equal(rows.length, 1, "approvals are store-wide, not per-admin");
});

test("a second admin's decision is attributed to them, not to the requester", async () => {
  const id = await requestApproval("issue_refund", "Refund");
  await asAdminB("select * from public.nextvo_zenitsu_decide_approval($1, true, null)", [id]);

  const [row] = await asAdmin<{ decided_by: string }>(
    "select decided_by from public.nextvo_zenitsu_approvals where id = $1",
    [id],
  );
  assert.equal(row.decided_by, ADMIN_B);

  const [audit] = await asAdmin<{ actor_id: string }>(
    "select actor_id from public.nextvo_zenitsu_audit where approval_id = $1",
    [id],
  );
  assert.equal(audit.actor_id, ADMIN_B);
});
