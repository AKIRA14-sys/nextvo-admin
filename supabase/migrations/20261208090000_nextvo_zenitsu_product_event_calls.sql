-- =====================================================================================
-- STEP 10 — Event-triggered calls: a product is published, Zenitsu rings the owner
--
-- The requirement is that Zenitsu *initiates* a call. Everything up to now has been the
-- owner calling Zenitsu; this is the reverse direction, and it needs three things that do
-- not exist yet:
--
--   1. A trustworthy event. It has to come from the publication itself, not from a button
--      in a page, so that a publish which rolls back leaves no event behind — and so that
--      every path to publication is covered. There are three (single, bulk, save).
--
--   2. A call that can ring. The existing session states begin at 'connecting', which
--      assumes someone already answered. An incoming call that nobody picks up has to be
--      representable, or "missed" cannot be recorded.
--
--   3. A way to tell a browser that something happened. Supabase Realtime does that, but
--      it filters by RLS and the event row is not the owner's, so a definer view hands the
--      browser exactly what it is allowed to see and nothing more.
--
-- Additive throughout. No table is dropped, no column is removed, no existing policy is
-- weakened, and no existing row is rewritten.
--
-- Apply order: after 20261207233000_nextvo_call_history_security.sql.
-- Filename:    20261208090000_nextvo_zenitsu_product_event_calls.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 1. The publication trigger
--
-- A BEFORE UPDATE trigger on products, because `active` is what makes a product visible on
-- the storefront — every publication path in this repository ends in
-- `update public.products set active = (status = 'published')`, and nothing else does.
--
-- Why a trigger rather than a call from the application:
--
--   - There are three publication functions and a direct editor save. Three call sites
--     means four places to forget, and the first forgotten one silently never rings.
--   - A trigger is inside the publisher's transaction. If the publish rolls back, the
--     event rolls back with it. An application-level "publish, then record the event"
--     pair has a window in between where a crash loses the notification, and the reverse
--     ordering has a window where an event is sent for a publish that never happened.
--     The requirement says not to fire on a rolled-back transaction; this is how that is
--     guaranteed rather than hoped for.
--
-- What it deliberately does NOT do: touch the caller's row, raise an exception, or do any
-- work that could make a publication fail. A notification system must never be able to
-- break the thing it is notifying about.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_capture_product_publication()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $capture$
begin
  -- Only the transition into visibility. Not an edit of a published product (old.active is
  -- already true), not a draft, not an unpublished, not a delete.
  if new.active is not true or coalesce(old.active, false) is true then
    return new;
  end if;

  -- Nobody to call: a migration, a seed script or a service-role repair has no owner
  -- identity, and inventing one would send a private call to the wrong person.
  if new.id is null or auth.uid() is null then
    return new;
  end if;

  insert into public.nextvo_zenitsu_events (
    event_type, dedup_key, admin_id, product_id, product_name, payload
  )
  values (
    'product.published',
    -- One event per product per publication instant. The product id in the key means a
    -- re-publish (unpublish, then publish again) is a new, legitimate event rather than a
    -- duplicate, because those are genuinely two publications.
    format('product.published:%s:%s', new.id, clock_timestamp()),
    auth.uid(),
    new.id,
    coalesce(left(new.name, 200), 'Unnamed product'),
    jsonb_build_object(
      'product_id', new.id,
      'product_name', coalesce(left(new.name, 200), 'Unnamed product'),
      'price_ngn', new.price_ngn,
      'stock_quantity', new.stock_quantity,
      'published_at', now()
    )
  )
  -- A trigger must not turn a retried transaction into a publish failure.
  on conflict (dedup_key) do nothing;

  return new;
end;
$capture$;

drop trigger if exists nextvo_capture_product_publication_trg on public.products;
create trigger nextvo_capture_product_publication_trg
  before update of active on public.products
  for each row
  execute function public.nextvo_capture_product_publication();

-- -------------------------------------------------------------------------------------
-- 2. The event ledger
--
-- One row per thing that happened, with its own processing state. This is the outbox: the
-- publication writes the event in the same transaction, and the handler claims it later.
-- Nothing is lost if the handler is down, and nothing is duplicated if it is called twice.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null check (event_type in ('product.published')),
  -- Natural key for idempotency; unique so a retried transaction cannot double-insert.
  dedup_key text not null unique,
  -- Who was doing it. Nullable because the row must survive that user being deleted,
  -- and because a publication by an unknown identity is still a fact worth recording.
  admin_id uuid references auth.users(id) on delete set null,
  product_id uuid,
  product_name text not null default '',
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),

  -- The handler's state machine. 'pending' is "not yet looked at".
  -- 'no_recipient' is a real terminal state, not a failure: a publication by somebody who
  -- is not an admin has nobody to ring, and that is not an error to retry.
  status text not null default 'pending'
    check (status in ('pending', 'dispatched', 'no_recipient', 'suppressed', 'failed')),
  -- Why it was suppressed: 'disabled', 'quiet', 'day_cap', 'dedup', 'rate', or a
  -- future reason. Kept as text so the gate can grow without a migration.
  suppressed_reason text,
  attempts integer not null default 0 check (attempts >= 0),
  last_error text,
  -- The call this event produced, if it produced one.
  call_id uuid references public.nextvo_call_sessions(id) on delete set null,

  created_at timestamptz not null default now(),
  processed_at timestamptz
);

create index if not exists nextvo_zenitsu_events_pending_idx
  on public.nextvo_zenitsu_events(created_at) where status = 'pending';
create index if not exists nextvo_zenitsu_events_admin_idx
  on public.nextvo_zenitsu_events(admin_id, created_at desc);
create index if not exists nextvo_zenitsu_events_call_idx
  on public.nextvo_zenitsu_events(call_id);

alter table public.nextvo_zenitsu_events enable row level security;

-- Read-only to the owner, and only their own rows. There is deliberately no insert,
-- update or delete policy: events are written by the trigger (definer, bypasses RLS) and
-- moved by the handler (definer). A browser that could write this table could fabricate a
-- call from Zenitsu.
drop policy if exists "nextvo admins read their own zenitsu events" on public.nextvo_zenitsu_events;
create policy "nextvo admins read their own zenitsu events" on public.nextvo_zenitsu_events
  for select to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_zenitsu_events from anon;
grant select on public.nextvo_zenitsu_events to authenticated;

-- -------------------------------------------------------------------------------------
-- 3. Incoming calls on an existing session table
--
-- The existing states assume an answered call: 'connecting' means "the audio path is being
-- established", which happens after someone says hello. An incoming call has an earlier
-- life, so three states precede it and one accompanies it:
--
--   ringing  — the owner's browser has been told, and it is ringing
--   declined — the owner pressed the red button
--   missed   — nobody pressed anything in time
--
-- The check constraint is widened rather than replaced, and nothing that was valid before
-- becomes invalid.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_call_sessions
  drop constraint if exists nextvo_call_sessions_status_check;
alter table public.nextvo_call_sessions
  add constraint nextvo_call_sessions_status_check
  check (status in ('ringing', 'connecting', 'active', 'ended', 'failed', 'declined', 'missed'));

alter table public.nextvo_call_sessions
  add column if not exists direction text not null default 'outgoing'
    check (direction in ('outgoing', 'incoming'));
-- The event that caused an incoming call, so the call and the reason cannot drift apart.
alter table public.nextvo_call_sessions
  add column if not exists event_id uuid references public.nextvo_zenitsu_events(id) on delete set null;
-- Why Zenitsu rang, in the words shown on the ringing screen.
alter table public.nextvo_call_sessions
  add column if not exists ring_reason text;
-- What the call will say when answered, generated at dispatch time.
alter table public.nextvo_call_sessions
  add column if not exists opening_message text;
-- When the phone started and stopped ringing, so "missed" has a measured basis rather than
-- an inference from created_at.
alter table public.nextvo_call_sessions
  add column if not exists ring_expires_at timestamptz;

create index if not exists nextvo_call_sessions_event_idx
  on public.nextvo_call_sessions(event_id);
create index if not exists nextvo_call_sessions_ringing_idx
  on public.nextvo_call_sessions(admin_id, ring_expires_at) where status = 'ringing';

-- -------------------------------------------------------------------------------------
-- 4. Preferences
--
-- The existing notification rules are per *kind* and global — one row for every low-stock
-- digest in the system. Event calls need a per-owner switch, because one administrator
-- finding these calls useful says nothing about another, and because a person may want to
-- silence calls at 2am without disabling low-stock alerts at 9am.
--
-- The defaults are chosen to be safe: enabled, but constrained by the existing gate's quiet
-- hours and daily cap, and with a hard ceiling on how many calls can ring per Lagos day.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_call_preferences (
  admin_id uuid primary key references auth.users(id) on delete cascade,
  -- Whether Zenitsu may ring for business events at all.
  event_calls_enabled boolean not null default true,
  -- Whether the ringing screen may also play a sound. Some owners keep the dashboard on a
  -- shared screen; a silent ring that still shows the card is a legitimate preference.
  ringtone_enabled boolean not null default true,
  -- Ceiling on rings per Lagos day, independent of the gate, because a burst of publishes
  -- should not become a burst of phone calls even if each one passes dedup.
  max_calls_per_day integer not null default 3 check (max_calls_per_day between 1 and 20),
  -- How long the phone rings before the call is considered missed.
  ring_seconds integer not null default 45 check (ring_seconds between 15 and 120),
  updated_at timestamptz not null default now()
);

alter table public.nextvo_zenitsu_call_preferences enable row level security;

drop policy if exists "nextvo admins manage their own call preferences" on public.nextvo_zenitsu_call_preferences;
create policy "nextvo admins manage their own call preferences" on public.nextvo_zenitsu_call_preferences
  for all to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid())
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_zenitsu_call_preferences from anon;
-- Preferences are the owner's own to edit, unlike call records.
grant select, insert, update on public.nextvo_zenitsu_call_preferences to authenticated;

-- -------------------------------------------------------------------------------------
-- 5. Dispatch: event → ringing call
--
-- Called by the server with the service-role client after an event is observed. Every
-- refusal is a recorded outcome, not a silent return, so "why did Zenitsu not call me"
-- has an answer in the table.
-- -------------------------------------------------------------------------------------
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
  v_call_id uuid;
  v_message text;
  v_lagos_day date := (now() at time zone 'Africa/Lagos')::date;
begin
  -- Only the server dispatches. A browser cannot make Zenitsu ring somebody.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required to dispatch calls' using errcode = '42501';
  end if;

  -- Claim the event atomically. Two concurrent dispatchers must not both ring.
  update public.nextvo_zenitsu_events e
  set status = 'dispatched', processed_at = now(), attempts = e.attempts + 1
  where e.id = p_event_id and e.status = 'pending'
  returning * into v_event;

  if v_event.id is null then
    select * into v_event from public.nextvo_zenitsu_events where id = p_event_id;
    -- Already handled, or never existed. Neither is an error worth retrying.
    return query select 'ignored'::text, null::uuid, coalesce(v_event.status, 'not_found')::text;
    return;
  end if;

  if v_event.admin_id is null then
    update public.nextvo_zenitsu_events set status = 'no_recipient', processed_at = now()
    where id = p_event_id;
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
    where id = p_event_id;
    return query select 'suppressed'::text, null::uuid, 'disabled'::text;
    return;
  end if;

  -- The existing gate: quiet hours, dedup, daily cap, minimum gap. Reused rather than
  -- reimplemented, and it logs its own refusals into the notification log.
  select * into v_gate
  from public.nextvo_notification_gate('product_published', v_event.dedup_key, now());

  if not v_gate.allowed then
    update public.nextvo_zenitsu_events
    set status = 'suppressed', suppressed_reason = v_gate.reason, processed_at = now()
    where id = p_event_id;
    return query select 'suppressed'::text, null::uuid, v_gate.reason;
    return;
  end if;

  -- The per-owner ceiling. Counted over calls that actually rang, declined or not: a call
  -- that was declined still cost the owner a moment of attention.
  select count(*) into v_calls_today
  from public.nextvo_call_sessions
  where admin_id = v_event.admin_id
    and direction = 'incoming'
    and status in ('ringing', 'connecting', 'active', 'ended', 'declined', 'missed')
    and (started_at at time zone 'Africa/Lagos')::date = v_lagos_day;

  if v_calls_today >= v_prefs.max_calls_per_day then
    update public.nextvo_zenitsu_events
    set status = 'suppressed', suppressed_reason = 'day_cap', processed_at = now()
    where id = p_event_id;
    return query select 'suppressed'::text, null::uuid, 'day_cap'::text;
    return;
  end if;

  -- One ring at a time. A second incoming call while one is already ringing would replace
  -- the card the owner is looking at, and the first would become unreachable.
  select * into v_session
  from public.nextvo_call_sessions s
  where s.admin_id = v_event.admin_id and s.status = 'ringing'
  order by s.started_at desc limit 1;

  if v_session.id is not null then
    -- Not lost: it is queued behind the ring already in progress by going back to pending,
    -- so the next poll picks it up once that call resolves.
    update public.nextvo_zenitsu_events
    set status = 'pending', attempts = greatest(attempts - 1, 0)
    where id = p_event_id;
    return query select 'deferred'::text, null::uuid, 'another call is ringing'::text;
    return;
  end if;

  v_message := format(
    'Sir, a new product has just been published on the NEXTVO storefront: %s. I wanted to keep you informed.',
    v_event.product_name
  );

  insert into public.nextvo_call_sessions (
    admin_id, status, direction, event_id, ring_reason, opening_message, ring_expires_at
  ) values (
    v_event.admin_id,
    'ringing',
    'incoming',
    p_event_id,
    format('New product published: %s', v_event.product_name),
    v_message,
    now() + (v_prefs.ring_seconds || ' seconds')::interval
  )
  returning id into v_call_id;

  update public.nextvo_zenitsu_events set call_id = v_call_id where id = p_event_id;

  -- Record the send in the existing notification log, so the daily cap counts this call and
  -- so the delivery appears in the same history as every other alert.
  perform public.nextvo_notification_record(
    'product_published', v_event.dedup_key, 'sent', 'in-app call', now()
  );

  return query select 'ringing'::text, v_call_id, null::text;
end;
$dispatch$;
revoke all on function public.nextvo_dispatch_event_call(uuid) from public, anon, authenticated;
grant execute on function public.nextvo_dispatch_event_call(uuid) to service_role;

-- -------------------------------------------------------------------------------------
-- 6. How the browser learns that it is ringing
--
-- RLS filters Realtime by the subscriber's own session, and the event row belongs to the
-- owner — but the *session* row is what rings, and it is already the owner's. Still, a
-- client should not have to learn SQL semantics to poll safely, so this view exists to be
-- the single thing the call listener reads.
--
-- SECURITY INVOKER on purpose: the view inherits the caller's RLS, so it cannot become a
-- way around the policies above.
-- -------------------------------------------------------------------------------------
create or replace view public.nextvo_incoming_calls
with (security_invoker = true)
as
select
  s.id,
  s.admin_id,
  s.status,
  s.ring_reason,
  s.opening_message,
  s.started_at,
  s.ring_expires_at,
  s.event_id,
  e.product_id,
  e.product_name
from public.nextvo_call_sessions s
left join public.nextvo_zenitsu_events e on e.id = s.event_id
where s.direction = 'incoming';

revoke all on public.nextvo_incoming_calls from anon;
grant select on public.nextvo_incoming_calls to authenticated;

-- -------------------------------------------------------------------------------------
-- 7. Answering, declining, missing
--
-- Three small definer functions rather than direct updates, because the transitions have
-- rules: only a ringing call can be answered, only once, and a call that expired cannot be
-- answered after the fact.
-- -------------------------------------------------------------------------------------

-- Answer: ringing → connecting, and the opening message becomes the first transcript turn
-- so the conversation the owner hears has a written counterpart.
create or replace function public.nextvo_call_answer(p_call_id uuid)
returns public.nextvo_call_sessions
language plpgsql
security definer
set search_path = pg_catalog, public
as $answer$
declare
  v_row public.nextvo_call_sessions;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.nextvo_call_sessions
  set status = 'connecting', started_at = now()
  where id = p_call_id
    and admin_id = auth.uid()
    and status = 'ringing'
    and (ring_expires_at is null or ring_expires_at > now())
  returning * into v_row;

  if v_row.id is null then
    -- Either it is not theirs, it is not ringing, or it expired. The caller is told the
    -- same thing in all three cases; distinguishing them would confirm another admin's id.
    raise exception 'That call is no longer ringing.';
  end if;

  if coalesce(v_row.opening_message, '') <> '' then
    insert into public.nextvo_call_turns (session_id, seq, role, content, origin, at_seconds)
    values (v_row.id, 1, 'zenitsu', v_row.opening_message, 'server', 0);
  end if;

  return v_row;
end;
$answer$;
revoke all on function public.nextvo_call_answer(uuid) from public, anon;
grant execute on function public.nextvo_call_answer(uuid) to authenticated;

-- Decline: ringing → declined. Terminal.
create or replace function public.nextvo_call_decline(p_call_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $decline$
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.nextvo_call_sessions
  set status = 'declined', ended_at = now(), ended_reason = 'declined'
  where id = p_call_id and admin_id = auth.uid() and status = 'ringing';

  if not found then
    raise exception 'That call is no longer ringing.';
  end if;
end;
$decline$;
revoke all on function public.nextvo_call_decline(uuid) from public, anon;
grant execute on function public.nextvo_call_decline(uuid) to authenticated;

-- Missed: ringing and past its expiry → missed. Called by the server sweep and by the
-- browser when it notices its own ring expired while the tab was asleep.
create or replace function public.nextvo_call_mark_missed(p_call_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $missed$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.nextvo_call_sessions
  set status = 'missed', ended_at = now(), ended_reason = 'missed'
  where id = p_call_id
    and status = 'ringing'
    and ring_expires_at is not null
    and ring_expires_at <= now()
    and (coalesce(auth.role(), '') = 'service_role' or admin_id = auth.uid());

  -- No exception when nothing matched: a sweep racing the owner's own browser both
  -- noticing the expiry is normal, and the second one has nothing to do.
end;
$missed$;
revoke all on function public.nextvo_call_mark_missed(uuid) from public, anon;
grant execute on function public.nextvo_call_mark_missed(uuid) to authenticated, service_role;

-- -------------------------------------------------------------------------------------
-- 8. The rule this feature depends on existing
-- -------------------------------------------------------------------------------------
insert into public.nextvo_notification_rules (kind, label, quiet_from_hour, quiet_to_hour, min_minutes_between, max_per_day)
values ('product_published', 'Product published call', 22, 7, 5, 5)
on conflict (kind) do nothing;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. Publishing creates exactly one event.
--    select count(*) from public.nextvo_zenitsu_events where product_id = '<id>';
--
-- 2. A rolled-back publication leaves no event — begin; publish; rollback; then count.
--
-- 3. As service_role: select * from public.nextvo_dispatch_event_call('<event>');
--    expect (ringing, <call id>, null). The session row is 'ringing' with a reason.
--
-- 4. Answering creates the opening turn:
--    select public.nextvo_call_answer('<call>');  -- then the turn at seq 1 exists.
--
-- 5. A second dispatch while one rings returns 'deferred' and leaves the event pending.
--
-- 6. As a plain admin, dispatch is refused:
--    select public.nextvo_dispatch_event_call('<event>');  -- expect: Service role required
--
-- 7. Events are read-only to the authenticated role:
--    insert into public.nextvo_zenitsu_events (event_type, dedup_key) values ('product.published','x');
--    -- expect: permission denied

-- -------------------------------------------------------------------------------------
-- Rollback (commented; additive, nothing is lost by reversing in this order)
-- -------------------------------------------------------------------------------------
-- drop view if exists public.nextvo_incoming_calls;
-- drop function if exists public.nextvo_call_answer(uuid);
-- drop function if exists public.nextvo_call_decline(uuid);
-- drop function if exists public.nextvo_call_mark_missed(uuid);
-- drop function if exists public.nextvo_dispatch_event_call(uuid);
-- drop trigger if exists nextvo_capture_product_publication_trg on public.products;
-- drop function if exists public.nextvo_capture_product_publication();
-- alter table public.nextvo_call_sessions drop column if exists ring_expires_at, ... ;
-- drop table if exists public.nextvo_zenitsu_call_preferences;
-- drop table if exists public.nextvo_zenitsu_events;
