import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * STEP 10 — event-triggered calls, verified against a real Postgres.
 *
 * The spec's Test A–D list, executed rather than described. The interesting cases are the
 * negative ones: a draft must not fire, an edit must not fire, a rolled-back publication
 * must leave nothing behind, and a duplicate dispatch must not produce a second ring.
 *
 * These are the assertions that decide whether the feature is real.
 */

let h: Harness;
const ADMIN = "e0000000-0000-4000-8000-000000000001";
const ADMIN_B = "e0000000-0000-4000-8000-000000000002";
const CUSTOMER = "e0000000-0000-4000-8000-000000000003";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asAdminB = <T>(sql: string, params: unknown[] = []) =>
  h.as<T>("authenticated", ADMIN_B, sql, params, ADMIN_CLAIMS);
const asService = <T>(sql: string, params: unknown[] = []) => h.as<T>("service_role", null, sql, params);

before(async () => {
  h = await createHarness();
  // The gate's minimum gap is a real product behaviour (five minutes between calls of the
  // same kind). These tests dispatch a dozen calls inside a second, so the gap would mask
  // every behaviour after the first. Stage 4 already proves the gap; the dedicated test
  // below restores it and proves it applies here too.
  // Quiet hours are disabled for the suite by setting start = end, which the schema
  // documents as "no window". Without this the suite is time-dependent: it passes at 15:00
  // Lagos and fails at 23:00, because the gate is correctly refusing to ring inside
  // 22:00-07:00. A test that depends on the wall clock is a test that will fail at 3am for
  // whoever runs CI. The dedicated test below restores the window and proves it applies.
  await h.raw(
    `update public.nextvo_notification_rules
     set min_minutes_between = 0, max_per_day = 500,
         quiet_from_hour = 0, quiet_to_hour = 0
     where kind = 'product_published'`,
  );
  await h.raw(
    `insert into auth.users (id, email) values ($1,'a@nextvo.test'), ($2,'b@nextvo.test'), ($3,'c@nextvo.test')`,
    [ADMIN, ADMIN_B, CUSTOMER],
  );

  // The per-owner ceiling is a separate, deliberately stricter limit (three rings a day).
  // The suite rings far more often than a real owner ever would, so it is raised here and
  // asserted on its own below.
  await h.raw(
    `insert into public.nextvo_zenitsu_call_preferences (admin_id, max_calls_per_day)
     values ($1, 20) on conflict (admin_id) do update set max_calls_per_day = 20`,
    [ADMIN],
  );
});

after(async () => {
  await h?.close();
});

/** Creates a product that is not yet published. */
async function draftProduct(name = "Test Blender"): Promise<string> {
  const [row] = await h.raw<{ id: string }>(
    `insert into public.products (id, name, slug, active, stock_quantity, price_ngn)
     values (gen_random_uuid(), $1, $2, false, 5, 12000) returning id`,
    [name, `slug-${Math.random().toString(36).slice(2, 9)}`],
  );
  return row.id;
}

async function publish(productId: string) {
  return asAdmin("select public.nextvo_admin_set_product_status($1,'published')", [productId]);
}

const events = () =>
  h.raw<{ id: string; status: string; product_name: string; admin_id: string }>(
    "select id, status, product_name, admin_id from public.nextvo_zenitsu_events order by created_at",
  );

// =====================================================================================
// TEST A — publication produces exactly one event, and only on a real publish
// =====================================================================================

test("publishing a product creates exactly one event", async () => {
  const id = await draftProduct("Premium Blender");
  await publish(id);

  const rows = await events();
  const mine = rows.filter((row) => row.product_name === "Premium Blender");
  assert.equal(mine.length, 1, "exactly one event per publication");
});

test("the event belongs to the admin who published it", async () => {
  const id = await draftProduct("Attributed Product");
  await publish(id);
  const [row] = await h.raw<{ admin_id: string }>(
    "select admin_id from public.nextvo_zenitsu_events where product_name = $1",
    ["Attributed Product"],
  );
  assert.equal(row.admin_id, ADMIN, "the event must be owned by the publisher, not by nobody");
});

test("saving a draft does not ring", async () => {
  const before = (await events()).length;
  await draftProduct("Still A Draft");
  const after = (await events()).length;
  assert.equal(after, before, "a draft is not a publication");
});

test("editing an already-published product does not ring again", async () => {
  const id = await draftProduct("Edited Product");
  await publish(id);
  const afterFirst = (await events()).filter((row) => row.product_name === "Edited Product").length;

  // The editor's save path: an update that leaves active true.
  await h.raw("update public.products set price_ngn = 15000, active = true where id = $1", [id]);
  const afterEdit = (await events()).filter((row) => row.product_name === "Edited Product").length;

  assert.equal(afterFirst, 1);
  assert.equal(afterEdit, 1, "an edit is not a new publication");
});

test("unpublishing does not ring", async () => {
  const id = await draftProduct("Unpublished Product");
  await publish(id);
  await asAdmin("select public.nextvo_admin_set_product_status($1,'unpublished')", [id]);
  const rows = (await events()).filter((row) => row.product_name === "Unpublished Product");
  assert.equal(rows.length, 1, "only the original publication is an event");
});

test("republishing is a new event, because it is a new publication", async () => {
  const id = await draftProduct("Republished Product");
  await publish(id);
  await asAdmin("select public.nextvo_admin_set_product_status($1,'unpublished')", [id]);
  await publish(id);

  const rows = (await events()).filter((row) => row.product_name === "Republished Product");
  assert.equal(rows.length, 2, "unpublish-then-publish is two publications of the same product");
});

test("a rolled-back publication leaves no event behind", async () => {
  // The requirement is explicit: no event when the transaction rolls back, and that is the
  // whole reason the capture is a trigger inside the publisher's transaction rather than a
  // call made after it.
  //
  // The harness shares one connection, so a deliberately aborted transaction would poison
  // every test after it. A savepoint proves the same property without that cost: roll back
  // to the savepoint and the publication — and the trigger's insert with it — is undone.
  const id = await draftProduct("Rolled Back Product");

  await h.raw("begin");
  await h.raw("savepoint publication");
  await asAdmin("select public.nextvo_admin_set_product_status($1,'published')", [id]);

  // While inside the savepoint, the trigger has fired and the event is visible.
  const during = (await events()).filter((row) => row.product_name === "Rolled Back Product");
  assert.equal(during.length, 1, "the trigger fires inside the transaction");

  await h.raw("rollback to savepoint publication");
  await h.raw("commit");

  const after = (await events()).filter((row) => row.product_name === "Rolled Back Product");
  assert.equal(after.length, 0, "a publication that did not commit must not have notified anyone");

  const [product] = await h.raw<{ active: boolean }>("select active from public.products where id = $1", [id]);
  assert.equal(product.active, false, "and the product itself was not published");
});

test("bulk publication rings once per product, not once for the batch", async () => {
  const ids = [await draftProduct("Bulk One"), await draftProduct("Bulk Two")];
  await asAdmin("select public.nextvo_admin_bulk_publication($1,'published')", [ids]);

  const rows = await events();
  assert.equal(rows.filter((row) => row.product_name === "Bulk One").length, 1);
  assert.equal(rows.filter((row) => row.product_name === "Bulk Two").length, 1);
});

// =====================================================================================
// TEST B — the call rings
// =====================================================================================

/**
 * Closes any ring left by an earlier test.
 *
 * One live call at a time is a product rule, so a leftover ring correctly defers the next
 * dispatch. Tests that are not about deferral have to settle it first, or they measure the
 * previous test's call instead of their own.
 */
async function settleRings() {
  await h.raw(
    "update public.nextvo_call_sessions set status='declined', ended_at=now(), ended_reason='declined' where status='ringing'",
  );
}

/** Dispatches the most recent event for a product and returns the outcome. */
async function dispatchLatest(productName: string) {
  const [event] = await h.raw<{ id: string }>(
    "select id from public.nextvo_zenitsu_events where product_name = $1 order by created_at desc limit 1",
    [productName],
  );
  const [row] = await asService<{ outcome: string; call_id: string | null; reason: string | null }>(
    "select * from public.nextvo_dispatch_event_call($1)",
    [event.id],
  );
  return { eventId: event.id, ...row };
}

test("dispatching a pending event creates a ringing incoming call", async () => {
  await settleRings();
  await publish(await draftProduct("Ringing Product"));
  const result = await dispatchLatest("Ringing Product");

  assert.equal(result.outcome, "ringing");
  assert.ok(result.call_id, "a call id must come back");

  const [call] = await h.raw<{ status: string; direction: string; ring_reason: string; opening_message: string }>(
    "select status, direction, ring_reason, opening_message from public.nextvo_call_sessions where id = $1",
    [result.call_id],
  );
  assert.equal(call.status, "ringing");
  assert.equal(call.direction, "incoming");
  assert.match(call.ring_reason, /New product published: Ringing Product/);
  assert.match(call.opening_message, /Sir, a new product has just been published/);
});

test("the same event dispatched twice rings only once", async () => {
  await settleRings();
  await publish(await draftProduct("Idempotent Product"));
  const first = await dispatchLatest("Idempotent Product");
  assert.equal(first.outcome, "ringing", `dispatch said: ${first.reason ?? "no reason"}`);

  // Second dispatch of the very same event.
  const [again] = await asService<{ outcome: string }>("select * from public.nextvo_dispatch_event_call($1)", [
    first.eventId,
  ]);
  assert.equal(again.outcome, "ignored", "a processed event is not dispatched again");

  const ringing = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_call_sessions where direction = 'incoming' and event_id = $1",
    [first.eventId],
  );
  assert.equal(ringing[0].n, 1, "exactly one call for one event");
});

test("answering creates the opening turn and moves the call to connecting", async () => {
  await settleRings();
  await publish(await draftProduct("Answered Product"));
  const result = await dispatchLatest("Answered Product");
  assert.ok(result.call_id);

  await asAdmin("select public.nextvo_call_answer($1)", [result.call_id]);

  const [call] = await h.raw<{ status: string }>("select status from public.nextvo_call_sessions where id = $1", [
    result.call_id,
  ]);
  assert.equal(call.status, "connecting");

  const turns = await h.raw<{ seq: number; role: string; origin: string; content: string }>(
    "select seq, role, origin, content from public.nextvo_call_turns where session_id = $1 order by seq",
    [result.call_id],
  );
  assert.equal(turns.length, 1, "the opening line becomes the first transcript turn");
  assert.equal(turns[0].role, "zenitsu");
  assert.equal(turns[0].origin, "server", "it was generated by the server, not transcribed");
  assert.match(turns[0].content, /Sir, a new product has just been published/);
});

test("declining records the call as declined and it cannot then be answered", async () => {
  await settleRings();
  await publish(await draftProduct("Declined Product"));
  const [probe] = await h.raw<{ cap: number; sent: number; gap: number }>(
    `select r.max_per_day as cap, r.min_minutes_between as gap,
            (select count(*)::int from public.nextvo_notification_log l
             where l.schedule_kind = 'product_published' and l.status = 'sent'
               and l.lagos_day = (now() at time zone 'Africa/Lagos')::date) as sent
     from public.nextvo_notification_rules r where r.kind = 'product_published'`,
  );
  const result = await dispatchLatest("Declined Product");
  assert.ok(
    result.call_id,
    `dispatch said: ${result.outcome} / ${result.reason ?? "no reason"}; cap=${probe.cap} sent=${probe.sent} gap=${probe.gap}`,
  );

  await asAdmin("select public.nextvo_call_decline($1)", [result.call_id]);

  const [call] = await h.raw<{ status: string; ended_reason: string; ended_at: string | null }>(
    "select status, ended_reason, ended_at from public.nextvo_call_sessions where id = $1",
    [result.call_id],
  );
  assert.equal(call.status, "declined");
  assert.equal(call.ended_reason, "declined");
  assert.ok(call.ended_at);

  // Answering a declined call is the failure mode that would resurrect it.
  await assert.rejects(() => asAdmin("select public.nextvo_call_answer($1)", [result.call_id]), /no longer ringing/i);
});

test("an expired ring becomes missed", async () => {
  await settleRings();
  await publish(await draftProduct("Missed Product"));
  const result = await dispatchLatest("Missed Product");
  assert.ok(result.call_id);

  // Age the ring past its expiry, as a sleeping laptop would.
  await h.raw("update public.nextvo_call_sessions set ring_expires_at = now() - interval '1 minute' where id = $1", [
    result.call_id,
  ]);
  await asAdmin("select public.nextvo_call_mark_missed($1)", [result.call_id]);

  const [call] = await h.raw<{ status: string; ended_reason: string }>(
    "select status, ended_reason from public.nextvo_call_sessions where id = $1",
    [result.call_id],
  );
  assert.equal(call.status, "missed");
  assert.equal(call.ended_reason, "missed");
});

test("a ring that has not expired is not marked missed", async () => {
  await settleRings();
  // The sweep must not cut short a call that is still ringing.
  await publish(await draftProduct("Still Ringing"));
  const result = await dispatchLatest("Still Ringing");
  assert.ok(result.call_id);

  await asAdmin("select public.nextvo_call_mark_missed($1)", [result.call_id]);
  const [call] = await h.raw<{ status: string }>("select status from public.nextvo_call_sessions where id = $1", [
    result.call_id,
  ]);
  assert.equal(call.status, "ringing", "a live ring is left alone");
});

test("a second event defers while one call is ringing", async () => {
  await settleRings();
  // One ring at a time: a second card would replace the first and make it unreachable.
  const first = await draftProduct("Concurrent One");
  const second = await draftProduct("Concurrent Two");
  await publish(first);
  await publish(second);

  const a = await dispatchLatest("Concurrent One");
  assert.equal(a.outcome, "ringing", "the account may already be ringing from an earlier test");

  const b = await dispatchLatest("Concurrent Two");
  assert.equal(b.outcome, "deferred");
  assert.equal(b.call_id, null);

  // Deferred is queued, not dropped: the event goes back to pending.
  const [event] = await h.raw<{ status: string }>("select status from public.nextvo_zenitsu_events where id = $1", [
    b.eventId,
  ]);
  assert.equal(event.status, "pending", "a deferred event must remain available for the next poll");
});

// =====================================================================================
// TEST C — preferences, quiet hours, caps
// =====================================================================================

test("the notification gate's minimum gap applies to calls too", async () => {
  await settleRings();
  // Restore the real value and show it suppresses a second call inside the window.
  await h.raw("update public.nextvo_call_sessions set status='declined', ended_at=now() where status='ringing'");
  await h.raw(
    "update public.nextvo_notification_rules set min_minutes_between = 5, max_per_day = 500 where kind = 'product_published'",
  );
  await h.raw("delete from public.nextvo_notification_log where schedule_kind = 'product_published'");

  await publish(await draftProduct("Gap First"));
  const first = await dispatchLatest("Gap First");
  assert.equal(first.outcome, "ringing");

  await h.raw("update public.nextvo_call_sessions set status='declined', ended_at=now() where status='ringing'");
  await publish(await draftProduct("Gap Second"));
  const second = await dispatchLatest("Gap Second");
  assert.equal(second.outcome, "suppressed");
  assert.equal(second.reason, "skipped_rate", "two calls inside five minutes is a rate refusal");

  // Back to zero for the remaining tests.
  await h.raw("update public.nextvo_notification_rules set min_minutes_between = 0 where kind = 'product_published'");
});

test("the per-owner daily ceiling stops a burst of rings", async () => {
  await settleRings();
  // Five rings today is already the ceiling for this test's own admin.
  await h.raw(
    `insert into public.nextvo_call_sessions
       (admin_id, status, direction, started_at, ended_at, ended_reason)
     select $1, 'declined', 'incoming', now() - interval '1 minute', now(), 'declined'
     from generate_series(1, 3)`,
    [ADMIN],
  );
  await h.raw("update public.nextvo_zenitsu_call_preferences set max_calls_per_day = 3 where admin_id = $1", [ADMIN]);

  await publish(await draftProduct("Over Ceiling"));
  const result = await dispatchLatest("Over Ceiling");
  assert.equal(result.outcome, "suppressed");
  assert.equal(result.reason, "day_cap", "a burst of publishes must not become a burst of calls");

  // Restore headroom for the remaining tests.
  await h.raw("update public.nextvo_zenitsu_call_preferences set max_calls_per_day = 20 where admin_id = $1", [ADMIN]);
});

test("disabled event calls produce a recorded suppression, not a call", async () => {
  await settleRings();
  await h.raw(
    `insert into public.nextvo_zenitsu_call_preferences (admin_id, event_calls_enabled)
     values ($1, false) on conflict (admin_id) do update set event_calls_enabled = false`,
    [ADMIN],
  );
  // Clear any ring so the deferral branch cannot mask the preference branch.
  await h.raw("update public.nextvo_call_sessions set status='declined', ended_at=now() where status='ringing'");

  await publish(await draftProduct("Suppressed Product"));
  const result = await dispatchLatest("Suppressed Product");

  assert.equal(result.outcome, "suppressed");
  assert.equal(result.reason, "disabled");

  const [event] = await h.raw<{ status: string; suppressed_reason: string }>(
    "select status, suppressed_reason from public.nextvo_zenitsu_events where id = $1",
    [result.eventId],
  );
  assert.equal(event.status, "suppressed");
  assert.equal(event.suppressed_reason, "disabled");
});

test("quiet hours suppress the call and say so", async () => {
  await settleRings();
  await h.raw("update public.nextvo_call_sessions set status='declined', ended_at=now() where status='ringing'");
  await h.raw("update public.nextvo_zenitsu_call_preferences set event_calls_enabled = true where admin_id = $1", [
    ADMIN,
  ]);
  // Make the current Lagos hour squarely inside a quiet window. The columns are 0..23, so
  // the window is [hour, hour+1) with the wrap handled explicitly rather than by computing
  // 24, which the check constraint rejects.
  const [hourRow] = await h.raw<{ h: number }>(
    "select extract(hour from (now() at time zone 'Africa/Lagos'))::int as h",
  );
  const from = hourRow.h;
  const to = (hourRow.h + 1) % 24;
  await h.raw(
    `update public.nextvo_notification_rules set quiet_from_hour = $1, quiet_to_hour = $2
     where kind = 'product_published'`,
    [from, to],
  );

  await publish(await draftProduct("Quiet Product"));
  const result = await dispatchLatest("Quiet Product");
  assert.equal(result.outcome, "suppressed");
  assert.equal(result.reason, "skipped_quiet");

  // Restore to "no window" so later tests stay independent of the wall clock.
  await h.raw(
    "update public.nextvo_notification_rules set quiet_from_hour = 0, quiet_to_hour = 0 where kind = 'product_published'",
  );
});

// =====================================================================================
// TEST D — security and isolation
// =====================================================================================

test("a browser cannot dispatch calls; only the service role can", async () => {
  await publish(await draftProduct("Unprivileged Dispatch"));
  const [event] = await h.raw<{ id: string }>(
    "select id from public.nextvo_zenitsu_events where product_name = 'Unprivileged Dispatch'",
  );

  // An admin is the most privileged browser identity there is, and still cannot make
  // Zenitsu ring somebody.
  await assert.rejects(
    () => asAdmin("select * from public.nextvo_dispatch_event_call($1)", [event.id]),
    /Service role required|permission denied/i,
  );
});

test("an admin cannot read another admin's events", async () => {
  const rows = await asAdminB<{ admin_id: string }>("select admin_id from public.nextvo_zenitsu_events");
  assert.ok(rows.every((row) => row.admin_id === ADMIN_B));
});

test("a customer sees no events at all", async () => {
  const rows = await h.as<{ id: string }>(
    "authenticated",
    CUSTOMER,
    "select id from public.nextvo_zenitsu_events",
    [],
    {},
  );
  assert.equal(rows.length, 0);
});

test("events cannot be fabricated from a browser", async () => {
  // If a client could insert here it could summon a call from Zenitsu at will.
  await assert.rejects(
    () =>
      asAdmin(
        `insert into public.nextvo_zenitsu_events (event_type, dedup_key, admin_id)
         values ('product.published','forged',$1)`,
        [ADMIN],
      ),
    /permission denied/i,
  );
});

test("events cannot be edited or deleted from a browser", async () => {
  const [row] = await h.raw<{ id: string }>("select id from public.nextvo_zenitsu_events limit 1");
  await assert.rejects(
    () => asAdmin("update public.nextvo_zenitsu_events set status='dispatched' where id=$1", [row.id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => asAdmin("delete from public.nextvo_zenitsu_events where id=$1", [row.id]),
    /permission denied/i,
  );
});

test("an admin cannot answer or decline another admin's call", async () => {
  await h.raw("update public.nextvo_call_sessions set status='declined', ended_at=now() where status='ringing'");
  await h.raw(
    `insert into public.nextvo_zenitsu_call_preferences (admin_id) values ($1)
     on conflict (admin_id) do nothing`,
    [ADMIN_B],
  );

  // A ring belonging to admin A.
  const [event] = await h.raw<{ id: string }>(
    `insert into public.nextvo_zenitsu_events (event_type, dedup_key, admin_id, product_name)
     values ('product.published', $1, $2, 'Cross Admin Product') returning id`,
    [`cross-${Date.now()}`, ADMIN],
  );
  const [dispatch] = await asService<{ outcome: string; call_id: string }>(
    "select * from public.nextvo_dispatch_event_call($1)",
    [event.id],
  );
  assert.equal(dispatch.outcome, "ringing");

  await assert.rejects(
    () => asAdminB("select public.nextvo_call_answer($1)", [dispatch.call_id]),
    /no longer ringing/i,
  );
  const [call] = await h.raw<{ status: string }>("select status from public.nextvo_call_sessions where id=$1", [
    dispatch.call_id,
  ]);
  assert.equal(call.status, "ringing", "the other admin's attempt changed nothing");
});

test("a ringing call for one admin is invisible to another", async () => {
  const rows = await asAdminB<{ id: string }>("select id from public.nextvo_incoming_calls where status = 'ringing'");
  assert.equal(rows.length, 0);
});

test("preferences are per admin and enforced", async () => {
  await asAdminB(
    `insert into public.nextvo_zenitsu_call_preferences (admin_id, max_calls_per_day)
     values ($1, 5) on conflict (admin_id) do update set max_calls_per_day = 5`,
    [ADMIN_B],
  );
  const [prefs] = await asAdminB<{ max_calls_per_day: number }>(
    "select max_calls_per_day from public.nextvo_zenitsu_call_preferences",
  );
  assert.equal(prefs.max_calls_per_day, 5);

  // Admin A's own preferences are untouched by that write.
  const [mine] = await h.raw<{ max_calls_per_day: number }>(
    "select max_calls_per_day from public.nextvo_zenitsu_call_preferences where admin_id = $1",
    [ADMIN],
  );
  assert.notEqual(mine.max_calls_per_day, 5, "another admin's write must not reach this row");
  assert.equal(mine.max_calls_per_day, 20, "and the owner's own value is what remains");
});

test("the incoming-call view is filtered by the caller's own RLS", async () => {
  // SECURITY INVOKER: if this view were definer, it would be a hole straight through the
  // policy on nextvo_call_sessions.
  const rows = await asAdmin<{ admin_id: string }>("select admin_id from public.nextvo_incoming_calls");
  assert.ok(rows.every((row) => row.admin_id === ADMIN));
});

test("deleting a product does not delete the record that Zenitsu called about it", async () => {
  // Business history outlives the product. The event and the call must survive.
  await settleRings();
  const id = await draftProduct("Ephemeral Product");
  await publish(id);
  const result = await dispatchLatest("Ephemeral Product");
  assert.ok(result.call_id, `dispatch said: ${result.outcome} / ${result.reason ?? "no reason"}`);

  await h.raw("delete from public.products where id = $1", [id]);

  const [event] = await h.raw<{ id: string; product_name: string }>(
    "select id, product_name from public.nextvo_zenitsu_events where id = $1",
    [result.eventId],
  );
  assert.ok(event, "the event survives the product");
  assert.equal(event.product_name, "Ephemeral Product", "and still says what it was about");

  const [call] = await h.raw<{ id: string }>("select id from public.nextvo_call_sessions where id = $1", [
    result.call_id,
  ]);
  assert.ok(call, "the call survives the product");
});

// =====================================================================================
// END-TO-END — the task's Test A and Test B, in one continuous run
//
// The tests above isolate behaviours. This walks the whole path a real publication takes,
// in order, with no resets in between — which is the only way to catch a feature that
// works one step at a time but not in sequence.
// =====================================================================================

test("end to end: publish → event → ring → answer → converse → end", async () => {
  await settleRings();
  await h.raw(
    `update public.nextvo_zenitsu_call_preferences
     set event_calls_enabled = true, max_calls_per_day = 20 where admin_id = $1`,
    [ADMIN],
  );

  // --- A: publish -------------------------------------------------------------------
  const id = await draftProduct("E2E Kettle");
  const [before] = await h.raw<{ active: boolean }>("select active from public.products where id = $1", [id]);
  assert.equal(before.active, false, "a draft is not visible");

  await publish(id);
  const [after] = await h.raw<{ active: boolean }>("select active from public.products where id = $1", [id]);
  assert.equal(after.active, true, "publishing makes it storefront-visible");

  const created = (await events()).filter((row) => row.product_name === "E2E Kettle");
  assert.equal(created.length, 1, "exactly one event for one publication");

  // --- B: ring ----------------------------------------------------------------------
  const [dispatch] = await asService<{ outcome: string; call_id: string | null }>(
    "select * from public.nextvo_dispatch_event_call($1)",
    [created[0].id],
  );
  assert.equal(dispatch.outcome, "ringing");

  const [call] = await h.raw<{ status: string; direction: string; ring_reason: string; opening_message: string }>(
    "select status, direction, ring_reason, opening_message from public.nextvo_call_sessions where id = $1",
    [dispatch.call_id],
  );
  assert.equal(call.status, "ringing");
  assert.equal(call.direction, "incoming");
  assert.match(call.ring_reason, /E2E Kettle/, "the ringing screen names the product");
  assert.match(call.opening_message, /Sir, a new product has just been published/);

  // --- answer -----------------------------------------------------------------------
  await asAdmin("select public.nextvo_call_answer($1)", [dispatch.call_id]);
  const [answered] = await h.raw<{ status: string }>("select status from public.nextvo_call_sessions where id = $1", [
    dispatch.call_id,
  ]);
  assert.equal(answered.status, "connecting");

  // --- converse ---------------------------------------------------------------------
  // The owner replies through browser speech recognition.
  await asAdmin("select * from public.nextvo_call_add_turn($1,'owner','Yes, that was me. Thank you.','browser',4)", [
    dispatch.call_id,
  ]);
  // Zenitsu answers through the server path.
  await asService("select * from public.nextvo_call_add_turn($1,'zenitsu','Noted, sir.','server',5)", [
    dispatch.call_id,
  ]);

  const turns = await h.raw<{ seq: number; role: string; origin: string }>(
    "select seq, role, origin from public.nextvo_call_turns where session_id = $1 order by seq",
    [dispatch.call_id],
  );
  assert.deepEqual(
    turns.map((turn) => turn.origin),
    ["server", "browser", "server"],
    "the transcript distinguishes what Zenitsu said from what the owner said",
  );

  // --- end --------------------------------------------------------------------------
  await asAdmin("select * from public.nextvo_call_end($1,'owner')", [dispatch.call_id]);
  const [ended] = await h.raw<{ status: string; ended_reason: string }>(
    "select status, ended_reason from public.nextvo_call_sessions where id = $1",
    [dispatch.call_id],
  );
  assert.equal(ended.status, "ended");
  assert.equal(ended.ended_reason, "owner");

  // --- and it cannot be replayed ----------------------------------------------------
  const [again] = await asService<{ outcome: string }>("select * from public.nextvo_dispatch_event_call($1)", [
    created[0].id,
  ]);
  assert.equal(again.outcome, "ignored", "a finished event never rings twice");
  const [count] = await h.raw<{ n: number }>(
    "select count(*)::int as n from public.nextvo_call_sessions where event_id = $1",
    [created[0].id],
  );
  assert.equal(count.n, 1);
});
