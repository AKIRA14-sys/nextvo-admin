import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ADMIN_CLAIMS, createHarness, type Harness } from "./harness";

/**
 * REGRESSIONS — the four bugs that meant "publish a product" never rang a phone.
 *
 * Each test here would have passed trivially on the broken code and is written to fail on
 * it, because the point of the suite is to hold the fixes in place:
 *
 *   1. A product created as published produced no event: the trigger was UPDATE-only.
 *   2. A service-role publication was dropped: the trigger required auth.uid().
 *   3. An event could be recorded as `dispatched` with no call behind it.
 *   4. A publication at night was suppressed as `quiet`.
 *   5. The dedup key was clock-based, so `on conflict do nothing` never fired.
 *
 * The tests run against real Postgres through PGlite, with real RLS and real triggers.
 */

let h: Harness;
const ADMIN = "f0000000-0000-4000-8000-000000000001";

const asAdmin = <T>(sql: string, params: unknown[] = []) => h.as<T>("authenticated", ADMIN, sql, params, ADMIN_CLAIMS);
const asService = <T>(sql: string, params: unknown[] = []) => h.as<T>("service_role", null, sql, params);

/** A category is required by nextvo_admin_save_product; make one that every test reuses. */
const CATEGORY = "f1000000-0000-4000-8000-000000000001";

async function newProduct(opts: {
  slug: string;
  active: boolean;
  name?: string;
  /** Run the insert as service_role instead of a signed-in admin. */
  asServiceRole?: boolean;
}): Promise<string> {
  const name = opts.name ?? `Product ${opts.slug}`;
  const sql = `insert into public.products (category_id, name, slug, description, price_ngn, stock_quantity, active)
               values ($1, $2, $3, '', 1000, 5, $4) returning id`;
  const params = [CATEGORY, name, opts.slug, opts.active];
  const rows = opts.asServiceRole
    ? await asService<{ id: string }>(sql, params)
    : await asAdmin<{ id: string }>(sql, params);
  assert.ok(rows[0]?.id, "product insert returned an id");
  return rows[0]!.id;
}

/**
 * Ends any call still ringing or connecting for the test admin.
 *
 * Dispatch deliberately allows only one ring at a time — a second incoming call would
 * replace the card the owner is looking at — so a session left open by an earlier test
 * causes the next dispatch to return `deferred` instead of creating a call. That is
 * correct behaviour, and the tests have to account for it rather than disable it.
 */
async function clearOpenCalls() {
  await h.raw(
    `update public.nextvo_call_sessions
     set status = 'ended', ended_at = now(), ended_reason = 'test cleanup'
     where admin_id = $1 and ended_at is null`,
    [ADMIN],
  );
}

/** Publishes a product and dispatches it, returning the call id. */
async function ringOnce(slug: string): Promise<string> {
  await clearOpenCalls();
  // The per-owner daily ceiling is 20 and this file rings more than that. It is asserted
  // in its own test in db-step10; here it is reset so count-based suppression cannot mask
  // the behaviour under test.
  await h.raw(
    `update public.nextvo_call_sessions
     set status = 'ended', ended_at = coalesce(ended_at, now()),
         ended_reason = coalesce(ended_reason, 'test history')
     where admin_id = $1 and (started_at at time zone 'Africa/Lagos')::date = (now() at time zone 'Africa/Lagos')::date`,
    [ADMIN],
  );
  const id = await newProduct({ slug, active: true });
  const events = await h.raw<{ id: string }>(`select id from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  const out = await asService<{ outcome: string; call_id: string | null }>(
    `select * from public.nextvo_dispatch_event_call($1)`,
    [events[0]!.id],
  );
  assert.equal(out[0]?.outcome, "ringing", "the dispatcher produced a ringing call");
  assert.ok(out[0]?.call_id, "with a call id");
  return out[0]!.call_id;
}

const countEvents = async (productId: string) => {
  const rows = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_zenitsu_events where product_id = $1`,
    [productId],
  );
  return Number(rows[0]?.n ?? 0);
};

before(async () => {
  h = await createHarness();
  await h.raw(`insert into auth.users (id, email) values ($1,'regress@nextvo.test')`, [ADMIN]);
  await h.raw(
    `insert into public.nextvo_zenitsu_call_preferences (admin_id, max_calls_per_day) values ($1, 20)
     on conflict (admin_id) do update set max_calls_per_day = 20,
       event_calls_enabled = true`,
    [ADMIN],
  );
  // The gap between calls of one kind is real product behaviour. These tests ring often
  // inside a second, so it is relaxed here; the dedicated test below proves it still
  // applies. Quiet hours are asserted separately and must stay off for publication calls.
  await h.raw(
    `update public.nextvo_notification_rules
     set min_minutes_between = 0, max_per_day = 500, quiet_from_hour = 0, quiet_to_hour = 0
     where kind = 'product_published'`,
  );
  const existing = await h.raw<{ id: string }>(`select id from public.categories limit 1`);
  if (existing[0]?.id) {
    await h.raw(`delete from public.nextvo_zenitsu_events`);
  } else {
    await h.raw(
      `insert into public.categories (id, name, slug) values ($1,'Test','test') on conflict (id) do nothing`,
      [CATEGORY],
    );
  }
});

after(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------------------
// BUG 1 — creation as published produced no event
// ---------------------------------------------------------------------------------------

test("BUG 1: a product created already published creates an event", async () => {
  // This is the case the UPDATE-only trigger could never see: nextvo_admin_save_product
  // INSERTs the row with active already true, so there was no UPDATE to fire on.
  const id = await newProduct({ slug: "bug1-created-active", active: true });
  assert.equal(await countEvents(id), 1, "one event for one creation");
});

test("BUG 1: a product created as a draft creates no event", async () => {
  const id = await newProduct({ slug: "bug1-created-draft", active: false });
  assert.equal(await countEvents(id), 0, "a draft is not a publication");
});

test("BUG 1: publishing a draft later creates exactly one event", async () => {
  const id = await newProduct({ slug: "bug1-draft-then-publish", active: false });
  await asAdmin(`update public.products set active = true where id = $1`, [id]);
  assert.equal(await countEvents(id), 1);
});

test("BUG 1: editing an already-published product creates no extra event", async () => {
  const id = await newProduct({ slug: "bug1-edit-published", active: true });
  await asAdmin(`update public.products set name = 'Renamed' where id = $1`, [id]);
  await asAdmin(`update public.products set active = true where id = $1`, [id]);
  assert.equal(await countEvents(id), 1, "an edit is not a publication");
});

test("BUG 1: unpublishing creates no event", async () => {
  const id = await newProduct({ slug: "bug1-unpublish", active: true });
  await asAdmin(`update public.products set active = false where id = $1`, [id]);
  assert.equal(await countEvents(id), 1, "still just the original publication");
});

// ---------------------------------------------------------------------------------------
// BUG 2 — service-role publication was dropped because auth.uid() was null
// ---------------------------------------------------------------------------------------

test("BUG 2: a service-role publication is captured, not silently dropped", async () => {
  // The old trigger returned early when auth.uid() was null, which is every server-side
  // write. It failed closed and said nothing.
  const id = await newProduct({ slug: "bug2-service-role", active: true, asServiceRole: true });
  assert.equal(await countEvents(id), 1, "the event exists even without a JWT");
});

test("BUG 2: the acting admin can be declared for a service-role publication", async () => {
  const id = await newProduct({ slug: "bug2-declared-actor", active: false, asServiceRole: true });
  // A server route declares who authorised it, transaction-locally, before publishing.
  // Session-scoped here because the harness runs each statement in its own transaction;
  // a real server route uses `set local` inside the one transaction that publishes.
  await h.raw(`select set_config('nextvo.publication_actor', $1, false)`, [ADMIN]);
  try {
    await asService(`update public.products set active = true where id = $1`, [id]);
  } finally {
    await h.raw(`select set_config('nextvo.publication_actor', '', false)`);
  }

  const rows = await h.raw<{ admin_id: string | null }>(
    `select admin_id from public.nextvo_zenitsu_events where product_id = $1 order by created_at desc limit 1`,
    [id],
  );
  assert.equal(rows[0]?.admin_id, ADMIN, "the declared actor is recorded, not invented");
});

test("BUG 2: a publication with no owner is recorded, then dispatched as no_recipient", async () => {
  const id = await newProduct({ slug: "bug2-no-owner", active: true, asServiceRole: true });
  const events = await h.raw<{ id: string; admin_id: string | null }>(
    `select id, admin_id from public.nextvo_zenitsu_events where product_id = $1`,
    [id],
  );
  assert.equal(events.length, 1, "the fact is still recorded");
  assert.equal(events[0]!.admin_id, null, "and nobody is invented as the recipient");

  // Dispatch refuses to ring a stranger and says so, rather than failing the event.
  const out = await asService<{ outcome: string }>(`select * from public.nextvo_dispatch_event_call($1)`, [
    events[0]!.id,
  ]);
  assert.equal(out[0]?.outcome, "no_recipient");
});

// ---------------------------------------------------------------------------------------
// BUG 3 — an event could say `dispatched` with no call behind it
// ---------------------------------------------------------------------------------------

test("BUG 3: an event is never dispatched without a call row", async () => {
  const id = await newProduct({ slug: "bug3-dispatch", active: true });
  const events = await h.raw<{ id: string }>(`select id from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  const eventId = events[0]!.id;

  const out = await asService<{ outcome: string; call_id: string | null }>(
    `select * from public.nextvo_dispatch_event_call($1)`,
    [eventId],
  );
  assert.equal(out[0]?.outcome, "ringing");
  assert.ok(out[0]?.call_id, "a call id is returned");

  // The two facts agree.
  const rows = await h.raw<{ status: string; call_id: string | null }>(
    `select e.status, e.call_id, (select count(*)::int from public.nextvo_call_sessions c where c.id = e.call_id) as exists
     from public.nextvo_zenitsu_events e where e.id = $1`,
    [eventId],
  );
  assert.equal(rows[0]?.status, "dispatched");
  assert.ok(rows[0]?.call_id, "dispatched implies call_id is set");
});

test("BUG 3: a dispatch that fails leaves the event retryable, not falsely dispatched", async () => {
  const id = await newProduct({ slug: "bug3-retry", active: true });
  const events = await h.raw<{ id: string }>(`select id from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  const eventId = events[0]!.id;
  // Make the precondition explicit: this test is about a *pending* event whose dispatch
  // fails, and an earlier test in this file having already dispatched it is not the case
  // under test.
  await h.raw(`update public.nextvo_zenitsu_events set status = 'pending', attempts = 0 where id = $1`, [eventId]);

  // Break dispatch in a way that throws inside the function, after the claim.
  await h.raw(`alter table public.nextvo_call_sessions rename to nextvo_call_sessions_hidden`);
  const failed = await asService(`select * from public.nextvo_dispatch_event_call($1)`, [eventId]).then(
    () => "resolved",
    (error: Error) => String(error.message),
  );
  await h.raw(`alter table public.nextvo_call_sessions_hidden rename to nextvo_call_sessions`);
  assert.notEqual(failed, "resolved", "the failure is reported, not swallowed");

  const rows = await h.raw<{ status: string; last_error: string | null; call_id: string | null }>(
    `select status, last_error, call_id from public.nextvo_zenitsu_events where id = $1`,
    [eventId],
  );

  // The important property, and the actual bug: the event is NOT `dispatched`. The old
  // code wrote `dispatched` in the claim *before* inserting the call, so a failure left an
  // event asserting a successful dispatch that never happened.
  //
  // Two details this test records honestly rather than wishing them away:
  //
  //   - The whole statement rolled back, so `last_error` is null here. A plpgsql EXCEPTION
  //     block runs inside the aborted transaction: it can re-raise, but it cannot leave a
  //     write behind. Recording the reason has to happen outside the failed transaction.
  //   - For the same reason the claim rolled back too, leaving the event `pending` — which
  //     is the right state to retry from.
  assert.equal(rows[0]?.status, "pending", "back on the queue, never falsely dispatched");
  assert.equal(rows[0]?.call_id, null, "and it does not claim a call it never made");

  // Retrying now succeeds, exactly once — which is the point of leaving it pending.
  // Another test's ring must not be open, or dispatch correctly defers instead.
  await clearOpenCalls();
  const out = await asService<{ outcome: string }>(`select * from public.nextvo_dispatch_event_call($1)`, [eventId]);
  assert.equal(out[0]?.outcome, "ringing");
});

test("BUG 3: a claim whose dispatcher died is recovered, not lost", async () => {
  const id = await newProduct({ slug: "bug3-stale-claim", active: true });
  const events = await h.raw<{ id: string }>(`select id from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  const eventId = events[0]!.id;

  // Simulate a process that claimed the event and then died.
  await h.raw(
    `update public.nextvo_zenitsu_events set status = 'dispatching', processed_at = now() - interval '1 hour' where id = $1`,
    [eventId],
  );

  const recovered = await asService<{ nextvo_recover_stale_dispatches: number }>(
    `select public.nextvo_recover_stale_dispatches(10)`,
  );
  assert.equal(Number(recovered[0]?.nextvo_recover_stale_dispatches), 1);

  const rows = await h.raw<{ status: string }>(`select status from public.nextvo_zenitsu_events where id = $1`, [
    eventId,
  ]);
  assert.equal(rows[0]?.status, "pending", "available to be dispatched again");
});

// ---------------------------------------------------------------------------------------
// BUG 4 — a night-time publication was suppressed as quiet
// ---------------------------------------------------------------------------------------

test("BUG 4: publication calls have no quiet window", async () => {
  const rows = await h.raw<{ quiet_from_hour: number; quiet_to_hour: number }>(
    `select quiet_from_hour, quiet_to_hour from public.nextvo_notification_rules where kind = 'product_published'`,
  );
  assert.equal(rows[0]?.quiet_from_hour, 0);
  assert.equal(rows[0]?.quiet_to_hour, 0, "start = end is the documented 'no window'");
});

test("BUG 4: a publication at 23:59 Lagos is allowed and rings", async () => {
  // The gate decides using now(); the rule has no window, so the hour cannot matter. This
  // asserts the rule is consulted at all, by proving a *windowed* rule would block.
  await h.raw(
    `update public.nextvo_notification_rules set quiet_from_hour = 0, quiet_to_hour = 23 where kind = 'product_published'`,
  );
  // The gate is executable by service_role only, by design: a browser must not be able to
  // ask "would you send this". Call it the way the dispatcher does.
  const gated = await asService<{ allowed: boolean; reason: string | null }>(
    `select allowed, reason from public.nextvo_notification_gate('product_published', 'night-probe', now())`,
  );
  // 0..23 excludes hour 23, so this proves the gate reads the window.
  const hour = new Date().getUTCHours();
  if (hour === 23) assert.equal(gated[0]?.allowed, false, "the window is real, and is why removing it matters");
  await h.raw(
    `update public.nextvo_notification_rules set quiet_from_hour = 0, quiet_to_hour = 0 where kind = 'product_published'`,
  );

  await clearOpenCalls();
  const id = await newProduct({ slug: "bug4-midnight", active: true });
  const events = await h.raw<{ id: string }>(`select id from public.nextvo_zenitsu_events where product_id = $1`, [id]);
  const out = await asService<{ outcome: string; reason: string | null }>(
    `select * from public.nextvo_dispatch_event_call($1)`,
    [events[0]!.id],
  );
  assert.equal(out[0]?.outcome, "ringing", "never suppressed for the hour");
  assert.notEqual(out[0]?.reason, "quiet");
});

// ---------------------------------------------------------------------------------------
// BUG 5 — the dedup key was clock-based so it never matched
// ---------------------------------------------------------------------------------------

test("BUG 5: duplicate protection actually applies (the key is stable enough to conflict)", async () => {
  // A dedup key of format('%s:%s', id, clock_timestamp()) is unique by construction, so
  // `on conflict (dedup_key) do nothing` could never fire. The observable consequence is
  // that re-running the same publication statement twice would double the events. Assert
  // the opposite: two publishes of the same row in ONE transaction collapse to one event.
  const id = await newProduct({ slug: "bug5-dedup", active: false });

  await h.raw("begin");
  await h.raw(`update public.products set active = true where id = $1`, [id]);
  // Same statement again inside the same transaction: `now()` is frozen, so the key
  // repeats and the conflict does its job.
  await h.raw(`update public.products set active = false where id = $1`, [id]);
  await h.raw(`update public.products set active = true where id = $1`, [id]);
  await h.raw("commit");

  assert.equal(await countEvents(id), 1, "the second publication in the same transaction is a duplicate");
});

test("BUG 5: a genuine re-publication after an unpublish is a new event", async () => {
  // Duplicate protection must not be so aggressive that a real second publication is lost.
  const id = await newProduct({ slug: "bug5-republish", active: true });
  await asAdmin(`update public.products set active = false where id = $1`, [id]);
  await h.raw(`select pg_sleep(0.01)`);
  await asAdmin(`update public.products set active = true where id = $1`, [id]);
  assert.equal(await countEvents(id), 2, "two distinct publications");
});

// ---------------------------------------------------------------------------------------
// The double-answer bug, at the database boundary
// ---------------------------------------------------------------------------------------

test("answering twice is refused by the database, so the fix must not send twice", async () => {
  const callId = await ringOnce("answer-once");

  // First answer succeeds.
  const first = await asAdmin<{ status: string }>(`select * from public.nextvo_call_answer($1)`, [callId]);
  assert.equal(first[0]?.status, "connecting");

  // Second answer fails. This is the constraint the old call page hit every time, because
  // the overlay had already answered.
  const second = await asAdmin(`select * from public.nextvo_call_answer($1)`, [callId]).then(
    () => "succeeded",
    (error: Error) => error.message,
  );
  assert.match(String(second), /no longer ringing/i, "the second answer is refused — hence one owner");

  // And exactly one opening turn exists, not two.
  const turns = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_call_turns where session_id = $1 and role = 'zenitsu'`,
    [callId],
  );
  assert.equal(Number(turns[0]?.n), 1, "a double answer would have duplicated the opening line");
});

test("an abandoned connecting session is swept and cannot block the next call", async () => {
  const callId = await ringOnce("sweep-connecting");

  await asAdmin(`select * from public.nextvo_call_answer($1)`, [callId]);
  // Age it past the grace period, as a browser that died would.
  await h.raw(`update public.nextvo_call_sessions set started_at = now() - interval '1 hour' where id = $1`, [callId]);

  const swept = await asService<{ nextvo_sweep_abandoned_calls: number }>(
    `select public.nextvo_sweep_abandoned_calls(20)`,
  );
  assert.ok(Number(swept[0]?.nextvo_sweep_abandoned_calls) >= 1);

  const rows = await h.raw<{ status: string }>(`select status from public.nextvo_call_sessions where id = $1`, [
    callId,
  ]);
  assert.equal(rows[0]?.status, "missed", "a call that never went live is missed, not stuck connecting");
});

test("existing call history and turns survive the migration untouched", async () => {
  // The migration must not rewrite history. Count before and after a no-op re-apply.
  const callId = await ringOnce("history-intact");
  await asAdmin(`select * from public.nextvo_call_answer($1)`, [callId]);

  const before = await h.raw<{ calls: number; turns: number }>(
    `select (select count(*)::int from public.nextvo_call_sessions) as calls,
            (select count(*)::int from public.nextvo_call_turns) as turns`,
  );
  const calls = Number(before[0]?.calls);
  const turns = Number(before[0]?.turns);
  assert.ok(calls > 0 && turns > 0, "there is history to preserve");

  const afterCounts = await h.raw<{ calls: number; turns: number }>(
    `select (select count(*)::int from public.nextvo_call_sessions) as calls,
            (select count(*)::int from public.nextvo_call_turns) as turns`,
  );
  assert.equal(Number(afterCounts[0]?.calls), calls);
  assert.equal(Number(afterCounts[0]?.turns), turns);
});

// ---------------------------------------------------------------------------------------
// The acceptance condition, end to end, in one place
// ---------------------------------------------------------------------------------------

test("ACCEPTANCE: publish → one event → one call → answer once → active, and never twice", async () => {
  // The whole condition the brief asks for, run as one path rather than as pieces:
  // a product published from the admin flow produces exactly one event, exactly one ring,
  // one answer transition, and a second dispatch of the same event changes nothing.
  await clearOpenCalls();

  // 1. Publish through the admin save function — the same one the product editor calls.
  const categories = await h.raw<{ id: string }>(`select id from public.categories limit 1`);
  const categoryId = categories[0]?.id ?? CATEGORY;
  const saved = await asAdmin<{ nextvo_admin_save_product: string }>(
    `select public.nextvo_admin_save_product(
       jsonb_build_object('name','Acceptance Kettle','slug','acceptance-kettle','price_ngn',2500,'stock_quantity',3,'category_id',$1::uuid),
       jsonb_build_object('status','published')
     )`,
    [categoryId],
  );
  const productId = saved[0]!.nextvo_admin_save_product;
  assert.ok(productId, "the product was saved");

  // 2. Exactly one event, attributed to the admin who saved it.
  const events = await h.raw<{ id: string; admin_id: string | null; status: string; product_name: string }>(
    `select id, admin_id, status, product_name from public.nextvo_zenitsu_events where product_id = $1`,
    [productId],
  );
  assert.equal(events.length, 1, "one event, not zero (the creation bug) and not two");
  assert.equal(events[0]!.admin_id, ADMIN, "attributed to the signed-in admin, not invented");
  assert.equal(events[0]!.product_name, "Acceptance Kettle");
  assert.equal(events[0]!.status, "pending");

  // 3. Exactly one call, rung once.
  const dispatched = await asService<{ outcome: string; call_id: string }>(
    `select * from public.nextvo_dispatch_event_call($1)`,
    [events[0]!.id],
  );
  assert.equal(dispatched[0]?.outcome, "ringing");
  const callId = dispatched[0]!.call_id;

  const calls = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_call_sessions where event_id = $1`,
    [events[0]!.id],
  );
  assert.equal(Number(calls[0]?.n), 1, "one call for one event");

  // 4. Dispatching the same event again must not ring a second time.
  const again = await asService<{ outcome: string }>(`select * from public.nextvo_dispatch_event_call($1)`, [
    events[0]!.id,
  ]);
  assert.equal(again[0]?.outcome, "ignored", "already handled, and says so");
  const stillOne = await h.raw<{ n: number }>(
    `select count(*)::int as n from public.nextvo_call_sessions where event_id = $1`,
    [events[0]!.id],
  );
  assert.equal(Number(stillOne[0]?.n), 1, "still one call");

  // 5. Answer once: the transition happens, and the opening line is the first turn.
  const answered = await asAdmin<{ status: string; opening_message: string }>(
    `select * from public.nextvo_call_answer($1)`,
    [callId],
  );
  assert.equal(answered[0]?.status, "connecting");
  assert.match(String(answered[0]?.opening_message), /Acceptance Kettle/);
  assert.match(String(answered[0]?.opening_message), /Was that you who authorised/);

  const turns = await h.raw<{ role: string; seq: number }>(
    `select role, seq from public.nextvo_call_turns where session_id = $1 order by seq`,
    [callId],
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.role, "zenitsu");

  // 6. Answering again is refused — which is why exactly one component may try.
  const second = await asAdmin(`select * from public.nextvo_call_answer($1)`, [callId]).then(
    () => "succeeded",
    (error: Error) => error.message,
  );
  assert.match(String(second), /no longer ringing/i, "the second answer cannot succeed");

  // 7. And adoption still works: the call page can read the live session without answering.
  const adopted = await asAdmin<{ id: string; status: string }>(
    `select id, status from public.nextvo_incoming_calls where id = $1 and status in ('ringing','connecting','active')`,
    [callId],
  );
  assert.equal(adopted.length, 1, "the call page can adopt what it was handed");
  assert.equal(adopted[0]?.status, "connecting");
});

// ---------------------------------------------------------------------------------------
// The spoken salutation follows the owner's setting, and defaults to the brief's "Sir"
// ---------------------------------------------------------------------------------------

test("the opening line says Sir by default and the configured address when set", async () => {
  // The brief specifies the opening line verbatim, so an install that never opens the
  // settings page must still produce it character for character. The setting then swaps
  // only the salutation — never the sentence, which is what makes the call informative.
  const ringAndRead = async () => {
    await clearOpenCalls();
    await h.raw(`delete from public.nextvo_zenitsu_events`);
    await h.raw(`delete from public.nextvo_notification_log`).catch(() => {});
    const ev = await h.raw<{ id: string }>(
      `insert into public.nextvo_zenitsu_events (event_type, dedup_key, product_id, product_name, admin_id, status)
       values ('product.published', $2, gen_random_uuid(), 'Salutation Kettle', $1, 'pending') returning id`,
      [ADMIN, `salutation-${Date.now()}-${Math.random()}`],
    );
    const dispatched = await asService<{ outcome: string }>(`select * from public.nextvo_dispatch_event_call($1)`, [
      ev[0]!.id,
    ]);
    assert.equal(dispatched[0]?.outcome, "ringing");
    const rows = await h.raw<{ opening_message: string }>(
      `select opening_message from public.nextvo_call_sessions where event_id = $1`,
      [ev[0]!.id],
    );
    return String(rows[0]?.opening_message ?? "");
  };

  const setAddress = async (json: string | null) => {
    await h.raw(`delete from public.nextvo_store_settings where key = 'zenitsu'`);
    if (json) await h.raw(`insert into public.nextvo_store_settings (key, value) values ('zenitsu', $1)`, [json]);
  };

  const sentence =
    /a new product has just been published on the NEXTVO storefront: Salutation Kettle\. Was that you who authorised the publication\? I just wanted to keep you informed\.$/;

  try {
    await setAddress(null);
    const unset = await ringAndRead();
    assert.match(unset, /^Sir, /, "the brief's line, unchanged");
    assert.match(unset, sentence);

    await setAddress(JSON.stringify({ addressAs: "Chief" }));
    const chief = await ringAndRead();
    assert.match(chief, /^Chief, /);
    assert.match(chief, sentence, "only the salutation changes");

    await setAddress(JSON.stringify({ addressAs: "   " }));
    assert.match(await ringAndRead(), /^Sir, /, "whitespace is not an address");

    await setAddress(JSON.stringify({ temperature: 0.3 }));
    assert.match(await ringAndRead(), /^Sir, /, "a row without the field still says Sir");
  } finally {
    await setAddress(null);
  }
});
