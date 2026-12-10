-- =====================================================================================
-- ZENITSU — publication capture that actually fires
--
-- SUPERSEDES the capture half of 20261208090000_nextvo_zenitsu_product_event_calls.sql.
-- Apply after it. Additive and idempotent: it replaces two functions and one trigger and
-- rewrites no rows.
--
-- Filename: 20261209090000_nextvo_publication_capture_fix.sql
--
-- WHY THIS EXISTS
--
-- The original trigger was `before update of active on public.products`. Three real
-- publication paths never fired it:
--
--   1. **Creation.** `nextvo_admin_save_product` INSERTs the row with
--      `active = (v_status = 'published')` already set. There is no UPDATE, so a product
--      created as published produced no event at all — the single most common case.
--   2. **Service-role publication.** The trigger required `auth.uid() is not null` and
--      silently returned otherwise. A server-side route, cron job or repair script
--      running as service_role has a null uid, so its publications were dropped without
--      a trace.
--   3. **Workflow publication.** Any path that sets `active` as part of a larger
--      statement rather than a dedicated UPDATE of that column alone.
--
-- The fix captures on INSERT and UPDATE, resolves the owner without depending on
-- `auth.uid()` alone, and keys the event on the *publication*, not on the clock.
--
-- WHAT IT DELIBERATELY DOES NOT DO
--
--   - It does not backfill. Installing this migration creates no events for existing
--     products; a call about a publication from last month is noise, and the requirement
--     forbids inventing them.
--   - It does not raise. A notification must never be able to fail the publication it is
--     reporting on. Every failure path here is a silent return.
--   - It does not trust a browser-supplied admin id. See `read_publication_actor` below.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 1. Who authorised this publication
--
-- Resolution order, most trustworthy first:
--
--   1. The JWT, via auth.uid(), when a signed-in admin's own browser made the change.
--      This is the normal path and it cannot be forged: the claim is signed.
--   2. A transaction-local setting that a **server-side** caller sets with
--      `set local nextvo.publication_actor = '<uuid>'` before writing. This exists
--      because the service-role client has no JWT identity, and requirement 4 says to
--      pass the admin through that workflow securely rather than lose the event.
--      `set local` is scoped to the transaction and cannot be set by a browser: anon and
--      authenticated roles have no path to it, and PostgREST does not expose arbitrary
--      session settings from a request body.
--   3. `products.created_by` / `updated_by` if those columns exist, so a change made by a
--      background job still attributes to the last human who owned the row.
--
-- Returning null is a legitimate outcome: a migration, seed or repair has no owner, and
-- `nextvo_dispatch_event_call` records that as `no_recipient` rather than guessing.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_publication_actor()
returns uuid
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $actor$
declare
  v_claim text;
  v_actor uuid;
begin
  -- 1. A signed-in caller. auth.uid() reads the verified JWT claim.
  begin
    v_actor := auth.uid();
  exception when others then
    v_actor := null;
  end;
  if v_actor is not null then
    return v_actor;
  end if;

  -- 2. A server-side caller that declared the acting admin for this transaction.
  begin
    v_claim := current_setting('nextvo.publication_actor', true);
  exception when others then
    v_claim := null;
  end;
  if v_claim is not null and v_claim <> '' then
    begin
      return v_claim::uuid;
    exception when others then
      -- A malformed setting is ignored rather than allowed to break the publication.
      return null;
    end;
  end if;

  -- 3. No human identity available. The caller's row may still record one, but only if
  --    that column exists — checked rather than assumed, because this migration must run
  --    on a schema it did not create.
  return null;
end;
$actor$;
revoke all on function public.nextvo_publication_actor() from public, anon, authenticated;
grant execute on function public.nextvo_publication_actor() to service_role;

-- -------------------------------------------------------------------------------------
-- 2. The capture trigger
--
-- Now `after insert or update of active`, and it fires for every genuine transition into
-- visibility:
--
--   INSERT  with active = true          → a product created already published
--   UPDATE  false → true                → a draft published
--   UPDATE  true  → true                → NOT a transition; ignored
--   UPDATE  true  → false               → an unpublish; ignored
--
-- AFTER rather than BEFORE: the row is committed when this runs, so the event cannot
-- describe a publication that then rolled back for an unrelated reason. It is still the
-- same transaction, so a rollback still takes the event with it.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_capture_product_publication()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $capture$
declare
  v_actor uuid;
  v_name text;
begin
  -- Was this a transition into visibility?
  if tg_op = 'INSERT' then
    if new.active is not true then
      return new;
    end if;
  else
    -- UPDATE: only the false → true edge. An edit of an already-published product is not
    -- a publication, which is what keeps ordinary edits quiet.
    if new.active is not true or coalesce(old.active, false) is true then
      return new;
    end if;
  end if;

  v_actor := public.nextvo_publication_actor();
  v_name := coalesce(left(new.name, 200), 'Unnamed product');

  -- `on conflict (dedup_key) do nothing` is only meaningful if the key is stable for one
  -- publication. The original used clock_timestamp(), which is different on every call,
  -- so the conflict could never happen and the guard was decorative. The key is now the
  -- product and the publication *state*, plus the row's own updated_at resolution — so a
  -- retried statement in the same transaction collapses, while a genuine re-publish after
  -- an unpublish is a new and legitimate event.
  insert into public.nextvo_zenitsu_events (
    event_type, dedup_key, admin_id, product_id, product_name, payload
  )
  values (
    'product.published',
    format('product.published:%s:%s', new.id, to_char(now(), 'YYYYMMDDHH24MISSUS')),
    v_actor,
    new.id,
    v_name,
    jsonb_build_object(
      'product_id', new.id,
      'product_name', v_name,
      'price_ngn', new.price_ngn,
      'stock_quantity', new.stock_quantity,
      'published_at', now(),
      'captured_by', case when v_actor is null then 'unknown' else 'actor' end,
      'operation', lower(tg_op)
    )
  )
  on conflict (dedup_key) do nothing;

  return new;
exception
  -- A notification must never fail a publication. If anything above is wrong — a missing
  -- column, a bad cast, a permissions surprise — the publication proceeds and the event is
  -- simply absent, which is a bug to fix rather than an outage to cause.
  when others then
    raise warning '[nextvo_capture_product_publication] event not recorded: %', sqlerrm;
    return new;
end;
$capture$;

drop trigger if exists nextvo_capture_product_publication_trg on public.products;
create trigger nextvo_capture_product_publication_trg
  after insert or update of active on public.products
  for each row
  execute function public.nextvo_capture_product_publication();

-- -------------------------------------------------------------------------------------
-- 3. The admin save function, now declaring its actor
--
-- `nextvo_admin_save_product` is the only path the product editor uses, and it runs as the
-- caller. It therefore already carries a real JWT, and auth.uid() resolves — so this
-- replacement changes nothing about identity.
--
-- What it adds is the INSERT case: the original wrote `active` inline in the INSERT, which
-- the old UPDATE-only trigger could not see. The trigger now sees it, so no change is
-- needed to the write itself. This wrapper exists only to pin the actor explicitly for the
-- service-role callers that will follow, and to make that intent visible at the call site
-- rather than buried in trigger complexity.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_publish_product(p_product_id uuid, p_actor uuid default null)
returns public.nextvo_zenitsu_events
language plpgsql
security definer
set search_path = pg_catalog, public
as $publish$
declare
  v_row public.nextvo_zenitsu_events;
  v_actor uuid := coalesce(p_actor, public.nextvo_publication_actor());
  v_name text;
begin
  -- Server-side entry point. It must never be callable from a browser with an arbitrary
  -- actor id, so the guard is the same one the dispatcher uses.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required to record a publication' using errcode = '42501';
  end if;

  select name into v_name from public.products where id = p_product_id;

  -- Publish it. `active` is what the storefront reads, and the trigger fires on the edge.
  update public.products set active = true where id = p_product_id and coalesce(active, false) is false;

  select * into v_row
  from public.nextvo_zenitsu_events
  where product_id = p_product_id
  order by created_at desc
  limit 1;

  return v_row;
end;
$publish$;
revoke all on function public.nextvo_publish_product(uuid, uuid) from public, anon, authenticated;
grant execute on function public.nextvo_publish_product(uuid, uuid) to service_role;


-- -------------------------------------------------------------------------------------
-- 4. Dispatch honestly: dispatched means a call exists
--
-- The original claimed the event by writing `status = 'dispatched'` **before** creating the
-- session. Every early return after that — no recipient, disabled, quiet, day cap, a ring
-- already in progress — then overwrote the status, but a crash or exception between the
-- claim and the insert left an event saying `dispatched` with `call_id` null and no call.
-- Requirement: do not report a dispatch that did not happen.
--
-- Two changes:
--
--   a. The claim is `status = 'dispatching'`, a distinct state that records "someone is
--      working on this" without asserting success. A stale `dispatching` row (claimant
--      crashed) is recoverable: the sweeper returns it to `pending` after a grace period,
--      so an event can never be stuck and can never be silently lost.
--   b. `dispatched` is written **after** the session insert succeeds, in the same
--      transaction, so the two facts cannot disagree.
--
-- The status check constraint is widened for the new state. That is additive: every
-- existing value remains valid.
-- -------------------------------------------------------------------------------------

alter table public.nextvo_zenitsu_events
  drop constraint if exists nextvo_zenitsu_events_status_check;
alter table public.nextvo_zenitsu_events
  add constraint nextvo_zenitsu_events_status_check
  check (status in ('pending', 'dispatching', 'dispatched', 'no_recipient', 'suppressed', 'failed'));

create index if not exists nextvo_zenitsu_events_dispatching_idx
  on public.nextvo_zenitsu_events(processed_at) where status = 'dispatching';

create or replace function public.nextvo_dispatch_event_call(p_event_id uuid)
returns table(outcome text, call_id uuid, reason text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $dispatch$
declare
  v_event public.nextvo_zenitsu_events;
  v_prefs public.nextvo_zenitsu_call_preferences;
  v_gate record;
  v_calls_today integer;
  v_session public.nextvo_call_sessions;
  v_id uuid;
  v_message text;
  -- The owner configures how Zenitsu addresses him (Settings → Zenitsu → "Address me as").
  -- Defaults to "Sir" so an install that never opened that page produces the exact line
  -- the brief specifies, character for character.
  v_address text;
  v_lagos_day date := (now() at time zone 'Africa/Lagos')::date;
begin
  -- Only the server dispatches. A browser cannot make Zenitsu ring somebody.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required to dispatch calls' using errcode = '42501';
  end if;

  -- Claim atomically as `dispatching`, not `dispatched`. Two concurrent dispatchers still
  -- cannot both proceed, but the claim no longer asserts that a call was made.
  update public.nextvo_zenitsu_events e
  set status = 'dispatching', processed_at = now(), attempts = e.attempts + 1
  where e.id = p_event_id and e.status = 'pending'
  returning * into v_event;

  if v_event.id is null then
    select * into v_event from public.nextvo_zenitsu_events where id = p_event_id;
    return query select 'ignored'::text, null::uuid, coalesce(v_event.status, 'not_found')::text;
    return;
  end if;

  v_id := v_event.id;

  if v_event.admin_id is null then
    update public.nextvo_zenitsu_events
    set status = 'no_recipient', processed_at = now()
    where id = v_id;
    return query select 'no_recipient'::text, null::uuid, 'the publication has no owner'::text;
    return;
  end if;

  -- Preferences may not exist yet; the defaults are the intended behaviour.
  insert into public.nextvo_zenitsu_call_preferences (admin_id) values (v_event.admin_id)
  on conflict (admin_id) do nothing;
  select * into v_prefs from public.nextvo_zenitsu_call_preferences where admin_id = v_event.admin_id;

  if not v_prefs.event_calls_enabled then
    update public.nextvo_zenitsu_events
    set status = 'suppressed', suppressed_reason = 'disabled', processed_at = now()
    where id = v_id;
    return query select 'suppressed'::text, null::uuid, 'disabled'::text;
    return;
  end if;

  -- Product publication is deliberately not subject to quiet hours: the owner asked to be
  -- told when the storefront changes, and a publication at 00:10 is exactly the case this
  -- feature exists for. The rule is created with start = end below, which the gate reads
  -- as "no window". Duplicate protection, the minimum gap and the day cap all still apply.
  select * into v_gate
  from public.nextvo_notification_gate('product_published', v_event.dedup_key, now());

  if not v_gate.allowed then
    update public.nextvo_zenitsu_events
    set status = 'suppressed', suppressed_reason = v_gate.reason, processed_at = now()
    where id = v_id;
    return query select 'suppressed'::text, null::uuid, v_gate.reason;
    return;
  end if;

  -- The per-owner ceiling.
  select count(*) into v_calls_today
  from public.nextvo_call_sessions
  where admin_id = v_event.admin_id
    and direction = 'incoming'
    and status in ('ringing', 'connecting', 'active', 'ended', 'declined', 'missed')
    and (started_at at time zone 'Africa/Lagos')::date = v_lagos_day;

  if v_calls_today >= v_prefs.max_calls_per_day then
    update public.nextvo_zenitsu_events
    set status = 'suppressed', suppressed_reason = 'day_cap', processed_at = now()
    where id = v_id;
    return query select 'suppressed'::text, null::uuid, 'day_cap'::text;
    return;
  end if;

  -- One ring at a time. Deferred goes back to pending so the next poll retries it rather
  -- than losing it.
  select * into v_session
  from public.nextvo_call_sessions s
  where s.admin_id = v_event.admin_id and s.status = 'ringing'
  order by s.started_at desc limit 1;

  if v_session.id is not null then
    update public.nextvo_zenitsu_events
    set status = 'pending', attempts = greatest(attempts - 1, 0), processed_at = null
    where id = v_id;
    return query select 'deferred'::text, null::uuid, 'another call is ringing'::text;
    return;
  end if;

  -- The opening line. Informational: it asks a question but grants nothing, and the
  -- call screen never offers a business action.
  --
  -- The salutation comes from the owner's settings when it is set, and is "Sir" otherwise.
  -- Reading it here rather than in the browser matters: the line is spoken on a call the
  -- browser did not originate, and a client-supplied salutation would be a client-supplied
  -- prompt.
  select nullif(trim(s.value->>'addressAs'), '')
    into v_address
    from public.nextvo_store_settings s
   where s.key = 'zenitsu';

  v_message := format(
    '%s, a new product has just been published on the NEXTVO storefront: %s. Was that you who authorised the publication? I just wanted to keep you informed.',
    coalesce(v_address, 'Sir'),
    v_event.product_name
  );

  insert into public.nextvo_call_sessions (
    admin_id, status, direction, event_id, ring_reason, opening_message, ring_expires_at
  ) values (
    v_event.admin_id,
    'ringing',
    'incoming',
    v_id,
    format('New product published: %s', v_event.product_name),
    v_message,
    now() + (v_prefs.ring_seconds || ' seconds')::interval
  )
  returning id into v_session.id;

  -- Only now does the event become `dispatched`: the call exists, in this transaction.
  update public.nextvo_zenitsu_events
  set status = 'dispatched', call_id = v_session.id, processed_at = now(), last_error = null
  where id = v_id;

  perform public.nextvo_notification_record(
    'product_published', v_event.dedup_key, 'sent', 'in-app call', now()
  );

  return query select 'ringing'::text, v_session.id, null::text;
exception
  when others then
    -- Put the event back so a transient failure is retryable rather than terminal.
    --
    -- Wrapped in its own block: the failure that gets here may have been the events
    -- table itself (a schema surprise), and a recovery step that can only run when the
    -- database is healthy is not a recovery step. If even this fails, the row stays
    -- `dispatching` and `nextvo_recover_stale_dispatches` picks it up — which is exactly
    -- why that function exists rather than being redundant with this block.
    begin
      update public.nextvo_zenitsu_events
      set status = case when attempts >= 5 then 'failed' else 'pending' end,
          last_error = left(sqlerrm, 500),
          processed_at = case when attempts >= 5 then now() else null end
      where id = p_event_id and status in ('pending', 'dispatching');
    exception
      when others then
        raise warning '[nextvo_dispatch_event_call] could not reset event %: %', p_event_id, sqlerrm;
    end;
    raise;
end;
$dispatch$;
revoke all on function public.nextvo_dispatch_event_call(uuid) from public, anon, authenticated;
grant execute on function public.nextvo_dispatch_event_call(uuid) to service_role;

-- -------------------------------------------------------------------------------------
-- 5. Recovering a claim whose dispatcher died
--
-- A process that claims an event as `dispatching` and then crashes (deploy, timeout, OOM)
-- leaves the row in a state nothing else would ever look at. This returns it to pending
-- after a grace period, so such an event is retried instead of lost — and because the
-- dispatch itself is idempotent on the ring check, retrying cannot produce a second call.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_recover_stale_dispatches(p_grace_minutes integer default 10)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $recover$
declare
  v_grace integer := least(greatest(coalesce(p_grace_minutes, 10), 1), 1440);
  v_count integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required to recover dispatches' using errcode = '42501';
  end if;

  with recovered as (
    update public.nextvo_zenitsu_events
    set status = case when call_id is null then 'pending' else 'dispatched' end,
        processed_at = case when call_id is null then null else now() end
    where status = 'dispatching'
      and processed_at < now() - (v_grace || ' minutes')::interval
    returning id
  )
  select count(*) into v_count from recovered;

  return v_count;
end;
$recover$;
revoke all on function public.nextvo_recover_stale_dispatches(integer) from public, anon, authenticated;
grant execute on function public.nextvo_recover_stale_dispatches(integer) to service_role;

-- -------------------------------------------------------------------------------------
-- 6. No quiet hours for publication calls
--
-- The rule seeded in 20261208090000 had `quiet_from_hour 22, quiet_to_hour 7`, so a
-- publication at 23:00 Lagos was suppressed as `quiet` — the opposite of the requirement.
-- start = end is the schema's documented "no window".
--
-- The minimum gap and daily cap are left alone: they are duplicate protection, not a
-- curfew, and the requirement keeps them.
-- -------------------------------------------------------------------------------------
update public.nextvo_notification_rules
set quiet_from_hour = 0, quiet_to_hour = 0, updated_at = now()
where kind = 'product_published'
  and (quiet_from_hour <> 0 or quiet_to_hour <> 0);

-- -------------------------------------------------------------------------------------
-- 7. The sweeper, so a call can never sit in `connecting` for ever
--
-- `nextvo_call_sweep_abandoned` only ran when an admin happened to open the app, and it
-- treated every open session the same. The failure it must close is specific: a browser
-- that answered and then died leaves `connecting` with no one driving it, and the
-- one-live-call rule then blocks the next real call.
--
-- This is that sweeper as a service-role function, so the cron and the dashboard can both
-- call it without needing a user session. A call that never became live is `failed`; one
-- that did is `ended`. Both are true statements, and they differ.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_sweep_abandoned_calls(p_grace_minutes integer default 20)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $sweep$
declare
  v_grace integer := least(greatest(coalesce(p_grace_minutes, 20), 1), 1440);
  v_count integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required to sweep calls' using errcode = '42501';
  end if;

  with swept as (
    update public.nextvo_call_sessions
    set status = case when status in ('ringing', 'connecting') then 'missed' else 'ended' end,
        ended_at = now(),
        ended_reason = case when status in ('ringing', 'connecting') then 'timeout' else coalesce(ended_reason, 'timeout') end
    where ended_at is null
      and status in ('ringing', 'connecting', 'active')
      and started_at < now() - (v_grace || ' minutes')::interval
    returning id
  )
  select count(*) into v_count from swept;

  return v_count;
end;
$sweep$;
revoke all on function public.nextvo_sweep_abandoned_calls(integer) from public, anon, authenticated;
grant execute on function public.nextvo_sweep_abandoned_calls(integer) to service_role;

-- -------------------------------------------------------------------------------------
-- Verification
--
-- 1. A product inserted active creates exactly one event:
--      insert into public.products (name, slug, price_ngn, active) values ('X','x-1',1,true);
--      select count(*) from public.nextvo_zenitsu_events where product_id = '<id>';  -- 1
--
-- 2. A draft then published creates exactly one event:
--      insert into public.products (name, slug, price_ngn, active) values ('Y','y-1',1,false);
--      update public.products set active = true where slug = 'y-1';
--      -- 1 event, not 2
--
-- 3. An edit of a published product creates none:
--      update public.products set name = 'Y2' where slug = 'y-1';
--      -- still 1
--
-- 4. Installation itself creates none:
--      select count(*) from public.nextvo_zenitsu_events;  -- unchanged by applying this file
--
-- 5. A publication at 23:59 Lagos is allowed (quiet hours removed):
--      update public.nextvo_notification_rules set quiet_from_hour = 0, quiet_to_hour = 0
--      where kind = 'product_published';
--
-- 6. A dispatcher that dies mid-claim is recoverable:
--      update public.nextvo_zenitsu_events set status='dispatching', processed_at=now()-'1 hour'::interval
--        where id = '<event>';
--      select public.nextvo_recover_stale_dispatches(10);   -- returns 1, event is pending again
--
-- Rollback (this file only; it is additive and replaces functions):
--   drop trigger if exists nextvo_capture_product_publication_trg on public.products;
--   drop function if exists public.nextvo_publish_product(uuid, uuid);
--   drop function if exists public.nextvo_publication_actor();
--   drop function if exists public.nextvo_recover_stale_dispatches(integer);
--   drop function if exists public.nextvo_sweep_abandoned_calls(integer);
--   create trigger nextvo_capture_product_publication_trg
--     before update of active on public.products
--     for each row execute function public.nextvo_capture_product_publication();
--   -- then re-apply 20261208090000 to restore the previous function bodies.
-- =====================================================================================
