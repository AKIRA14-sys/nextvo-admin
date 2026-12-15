-- =====================================================================================
-- STEP 16 — The mobile channel: device pushes, call events, call summaries
--
-- The Android app is a communication client for the same Zenitsu, not a second assistant.
-- Everything it needs already exists in this schema: call sessions, turns, approvals,
-- preferences. This migration adds only what a phone needs and a browser did not:
--
--   1. Push devices. An FCM token belongs to one installation; Zenitsu may only ring a
--      phone whose token the authenticated owner registered. Tokens are registered and
--      revoked through definer functions, never by a raw table write.
--   2. Call events. An append-only lifecycle log written by a trigger on the session
--      table, so every path (web page, cron, phone) records the same transitions, plus
--      delivery outcomes the server records when it pushes a ring.
--   3. Call summaries. A short summary and follow-ups for a finished call, stored once
--      and read back in history. Written only for a finished call the caller owns.
--   4. Two widened checks, additively: `transport` accepts 'mobile', and a turn's origin
--      accepts 'device' (the phone's own speech recogniser produced the text — not
--      independently verified, and labelled as such, exactly like 'browser').
--
-- What this deliberately does NOT create: a second sessions table, a second preferences
-- store, or a parallel call pipeline. `nextvo_call_sessions`, `nextvo_call_turns`,
-- `nextvo_zenitsu_call_preferences` and `nextvo_notification_rules` are reused as they
-- are. The requested "call settings" surface is the existing preference and notification
-- rule rows, not another table.
--
-- Nothing here is destructive: no table or column is removed, no row is deleted, and no
-- existing policy is weakened.
--
-- Apply order: after 20261211100000_nextvo_zenitsu_supplier_intelligence.sql.
-- Filename:    20261215100000_nextvo_zenitsu_mobile.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 1. Widen two checks so a mobile call is representable
--
-- Dropped and re-added rather than replaced inline because a check constraint cannot be
-- altered in place. Both new sets are supersets of the old ones, so every row that was
-- valid before is still valid after.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_call_sessions
  drop constraint if exists nextvo_call_sessions_transport_check;
alter table public.nextvo_call_sessions
  add constraint nextvo_call_sessions_transport_check
  check (transport in ('browser', 'mobile'));

alter table public.nextvo_call_turns
  drop constraint if exists nextvo_call_turns_origin_check;
alter table public.nextvo_call_turns
  add constraint nextvo_call_turns_origin_check
  check (origin in ('browser', 'server', 'typed', 'device'));

-- The turn function is replaced so an authenticated caller may record 'device' — the
-- same trust level as 'browser': client-side speech recognition, unverified. 'server'
-- remains exclusive to the service role.
create or replace function public.nextvo_call_add_turn(
  p_session_id uuid,
  p_role text,
  p_content text,
  p_origin text,
  p_at_seconds numeric default null
)
returns public.nextvo_call_turns
language plpgsql
security definer
set search_path = pg_catalog, public
as $turn$
declare
  v_row public.nextvo_call_turns;
  v_next integer;
  v_session public.nextvo_call_sessions;
begin
  if not public.nextvo_is_admin() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  -- A service-role connection has no auth.uid(), so ownership is scoped differently for
  -- it: the route has already checked the session belongs to the caller before it asks
  -- the server to store the answer.
  if coalesce(auth.role(), '') = 'service_role' then
    select * into v_session from public.nextvo_call_sessions where id = p_session_id;
  else
    select * into v_session
    from public.nextvo_call_sessions
    where id = p_session_id and admin_id = auth.uid();
  end if;

  if v_session.id is null then
    raise exception 'That call does not exist.';
  end if;
  if v_session.ended_at is not null then
    raise exception 'That call has ended; turns cannot be added to it.';
  end if;

  -- 'browser', 'typed' and 'device' are the claims a signed-in client may make about
  -- text it produced. 'server' is accepted only from a service-role connection.
  if p_origin not in ('browser', 'typed', 'device') then
    if p_origin <> 'server'
       or coalesce(auth.role(), '') <> 'service_role' then
      raise exception 'A caller cannot record an origin of %; only the server sets that.', p_origin;
    end if;
  end if;

  select coalesce(max(seq), 0) + 1 into v_next
  from public.nextvo_call_turns where session_id = p_session_id;

  insert into public.nextvo_call_turns (session_id, seq, role, content, origin, at_seconds)
  values (p_session_id, v_next, p_role, p_content, p_origin, p_at_seconds)
  returning * into v_row;

  -- The first owner turn is what makes the audio path "live".
  if v_session.status = 'connecting' then
    update public.nextvo_call_sessions set status = 'active' where id = p_session_id;
  end if;

  return v_row;
end;
$turn$;
revoke all on function public.nextvo_call_add_turn(uuid,text,text,text,numeric) from public, anon;
grant execute on function public.nextvo_call_add_turn(uuid,text,text,text,numeric) to authenticated, service_role;

-- -------------------------------------------------------------------------------------
-- 2. Starting an outgoing call from the phone
--
-- Same rules as nextvo_call_start — one live call per admin, a conversation id that is
-- not the caller's is treated as absent — with one difference: the session is recorded
-- with transport 'mobile' and direction 'outgoing', so history can tell a phone call
-- from a browser call without guessing from a user agent.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_start_mobile(p_conversation_id uuid default null)
returns public.nextvo_call_sessions
language plpgsql
security definer
set search_path = pg_catalog, public
as $mobile_start$
declare
  v_row public.nextvo_call_sessions;
  v_open integer;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select count(*) into v_open
  from public.nextvo_call_sessions
  where admin_id = auth.uid() and ended_at is null;

  if v_open > 0 then
    raise exception 'A call is already in progress. End it before starting another.';
  end if;

  -- A conversation id that is not this admin's is treated as absent rather than refused,
  -- so guessing one neither joins the call to it nor reveals that it exists.
  if p_conversation_id is not null and not exists (
    select 1 from public.nextvo_zenitsu_conversations c
    where c.id = p_conversation_id and c.admin_id = auth.uid()
  ) then
    p_conversation_id := null;
  end if;

  insert into public.nextvo_call_sessions (admin_id, conversation_id, status, direction, transport)
  values (auth.uid(), p_conversation_id, 'connecting', 'outgoing', 'mobile')
  returning * into v_row;

  return v_row;
end;
$mobile_start$;
revoke all on function public.nextvo_call_start_mobile(uuid) from public, anon;
grant execute on function public.nextvo_call_start_mobile(uuid) to authenticated;

-- -------------------------------------------------------------------------------------
-- 3. The call event log
--
-- Written by a trigger rather than by each caller, for the same reason the publication
-- event is captured by a trigger: a web page, the cron and the phone all move a session
-- through states, and a log maintained by three call sites is a log that is missing the
-- fourth. The trigger records the transition only; it never changes the session row and
-- never raises, so it cannot break a call.
--
-- Server-side delivery outcomes (push sent / skipped) are inserted by the service role
-- with its blanket grant. Clients read their own rows and nothing else.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_call_events (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.nextvo_call_sessions(id) on delete cascade,
  admin_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null check (event_type in (
    'created', 'status_changed', 'push_sent', 'push_skipped', 'push_failed', 'summary_saved'
  )),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists nextvo_call_events_session_idx
  on public.nextvo_call_events(session_id, created_at);
create index if not exists nextvo_call_events_admin_idx
  on public.nextvo_call_events(admin_id, created_at desc);

alter table public.nextvo_call_events enable row level security;

drop policy if exists "nextvo admins read their call events" on public.nextvo_call_events;
create policy "nextvo admins read their call events" on public.nextvo_call_events
  for select to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_call_events from anon;
-- Read-only to the owner; the trigger writes as definer, and delivery outcomes are
-- written by the service role.
grant select on public.nextvo_call_events to authenticated;

create or replace function public.nextvo_record_call_event()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $event$
begin
  if tg_op = 'INSERT' then
    insert into public.nextvo_call_events (session_id, admin_id, event_type, detail)
    values (
      new.id, new.admin_id, 'created',
      jsonb_build_object('status', new.status, 'direction', new.direction, 'transport', new.transport)
    );
    return new;
  end if;

  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    insert into public.nextvo_call_events (session_id, admin_id, event_type, detail)
    values (
      new.id, new.admin_id, 'status_changed',
      jsonb_build_object('from', old.status, 'to', new.status, 'ended_reason', new.ended_reason)
    );
  end if;

  return new;
end;
$event$;
revoke all on function public.nextvo_record_call_event() from public, anon;

drop trigger if exists nextvo_call_events_record on public.nextvo_call_sessions;
create trigger nextvo_call_events_record
  after insert or update of status on public.nextvo_call_sessions
  for each row execute function public.nextvo_record_call_event();

-- -------------------------------------------------------------------------------------
-- 4. Call summaries
--
-- One summary per finished call: a short prose recap and up to ten follow-up items. The
-- text is generated by the same gateway and prompt layers as everything else, then
-- stored here; it is never generated on read and never fabricated in the route.
--
-- Inserted only through nextvo_call_summary_save, which refuses a live call and returns
-- the existing row on a repeat request, so two devices asking at once cannot produce
-- two summaries or a conflict error.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_call_summaries (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null unique references public.nextvo_call_sessions(id) on delete cascade,
  admin_id uuid not null references auth.users(id) on delete cascade,
  summary text not null check (length(summary) between 1 and 4000),
  follow_ups jsonb not null default '[]'::jsonb
    check (jsonb_typeof(follow_ups) = 'array' and jsonb_array_length(follow_ups) <= 10),
  provider text check (provider is null or length(provider) <= 40),
  model text check (model is null or length(model) <= 120),
  created_at timestamptz not null default now()
);

create index if not exists nextvo_call_summaries_admin_idx
  on public.nextvo_call_summaries(admin_id, created_at desc);

alter table public.nextvo_call_summaries enable row level security;

drop policy if exists "nextvo admins read their call summaries" on public.nextvo_call_summaries;
create policy "nextvo admins read their call summaries" on public.nextvo_call_summaries
  for select to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_call_summaries from anon;
grant select on public.nextvo_call_summaries to authenticated;

create or replace function public.nextvo_call_summary_save(
  p_session_id uuid,
  p_summary text,
  p_follow_ups jsonb default '[]'::jsonb,
  p_provider text default null,
  p_model text default null
)
returns public.nextvo_call_summaries
language plpgsql
security definer
set search_path = pg_catalog, public
as $summary$
declare
  v_row public.nextvo_call_summaries;
  v_session public.nextvo_call_sessions;
  v_follow_ups jsonb := coalesce(p_follow_ups, '[]'::jsonb);
  v_item jsonb;
  v_count integer := 0;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select * into v_session
  from public.nextvo_call_sessions
  where id = p_session_id and admin_id = auth.uid();

  if v_session.id is null then
    raise exception 'That call does not exist.';
  end if;
  if v_session.ended_at is null then
    raise exception 'Only a finished call can be summarised.';
  end if;

  if p_summary is null or length(trim(p_summary)) < 1 then
    raise exception 'A summary is required.';
  end if;

  if jsonb_typeof(v_follow_ups) <> 'array' then
    raise exception 'Follow-ups must be an array of short sentences.';
  end if;

  for v_item in select * from jsonb_array_elements(v_follow_ups) loop
    v_count := v_count + 1;
    if jsonb_typeof(v_item) <> 'string' or length(v_item #>> '{}') > 300 or length(trim(v_item #>> '{}')) < 1 then
      raise exception 'Each follow-up must be a non-empty sentence of at most 300 characters.';
    end if;
  end loop;

  if v_count > 10 then
    raise exception 'At most ten follow-ups are kept per call.';
  end if;

  -- Idempotent: the first summary written for a call is the summary of that call.
  select * into v_row from public.nextvo_call_summaries where session_id = p_session_id;
  if v_row.id is not null then
    return v_row;
  end if;

  insert into public.nextvo_call_summaries (session_id, admin_id, summary, follow_ups, provider, model)
  values (
    p_session_id,
    auth.uid(),
    left(trim(p_summary), 4000),
    v_follow_ups,
    nullif(left(trim(coalesce(p_provider, '')), 40), ''),
    nullif(left(trim(coalesce(p_model, '')), 120), '')
  )
  returning * into v_row;

  insert into public.nextvo_call_events (session_id, admin_id, event_type, detail)
  values (
    p_session_id, auth.uid(), 'summary_saved',
    jsonb_build_object('provider', v_row.provider, 'model', v_row.model)
  );

  return v_row;
end;
$summary$;
revoke all on function public.nextvo_call_summary_save(uuid,text,jsonb,text,text) from public, anon;
grant execute on function public.nextvo_call_summary_save(uuid,text,jsonb,text,text) to authenticated;

-- -------------------------------------------------------------------------------------
-- 5. Push devices (FCM tokens)
--
-- A token is a capability to ring one installation. Registering and revoking go through
-- definer functions so the token's shape is validated in Postgres and a signed-in client
-- cannot write another admin's device row. The unique constraint on the token makes
-- re-registration an update rather than a second row: a reinstalled app has one device.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_push_devices (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  platform text not null default 'android' check (platform in ('android')),
  token text not null unique check (length(token) between 20 and 4096),
  device_name text check (device_name is null or length(device_name) <= 80),
  app_version text check (app_version is null or length(app_version) <= 40),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_error text check (last_error is null or length(last_error) <= 300)
);

create index if not exists nextvo_push_devices_admin_idx
  on public.nextvo_push_devices(admin_id, active);

alter table public.nextvo_push_devices enable row level security;

drop policy if exists "nextvo admins read their push devices" on public.nextvo_push_devices;
create policy "nextvo admins read their push devices" on public.nextvo_push_devices
  for select to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_push_devices from anon;
-- No insert/update/delete grant: writes go through the two definer functions below.
grant select on public.nextvo_push_devices to authenticated;

create or replace function public.nextvo_push_device_register(
  p_token text,
  p_device_name text default null,
  p_app_version text default null,
  p_platform text default 'android'
)
returns public.nextvo_push_devices
language plpgsql
security definer
set search_path = pg_catalog, public
as $device_register$
declare
  v_row public.nextvo_push_devices;
  v_token text := trim(coalesce(p_token, ''));
  v_platform text := coalesce(nullif(trim(coalesce(p_platform, '')), ''), 'android');
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if length(v_token) < 20 or length(v_token) > 4096 then
    raise exception 'A push token is required.';
  end if;
  if v_platform <> 'android' then
    raise exception 'Unsupported device platform.';
  end if;

  -- The token identifies one installation. Whoever presents it is that device signing in,
  -- so a repeat registration updates ownership, name and liveness in one statement.
  insert into public.nextvo_push_devices (admin_id, platform, token, device_name, app_version, active, last_seen_at)
  values (
    auth.uid(),
    v_platform,
    v_token,
    nullif(left(trim(coalesce(p_device_name, '')), 80), ''),
    nullif(left(trim(coalesce(p_app_version, '')), 40), ''),
    true,
    now()
  )
  on conflict (token) do update
    set admin_id = auth.uid(),
        platform = excluded.platform,
        device_name = excluded.device_name,
        app_version = excluded.app_version,
        active = true,
        last_seen_at = now(),
        revoked_at = null,
        last_error = null
  returning * into v_row;

  return v_row;
end;
$device_register$;
revoke all on function public.nextvo_push_device_register(text,text,text,text) from public, anon;
grant execute on function public.nextvo_push_device_register(text,text,text,text) to authenticated;

create or replace function public.nextvo_push_device_revoke(p_token text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $device_revoke$
declare
  v_found boolean := false;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.nextvo_push_devices
  set active = false, revoked_at = coalesce(revoked_at, now())
  where admin_id = auth.uid()
    and token = trim(coalesce(p_token, ''));

  v_found := found;
  return v_found;
end;
$device_revoke$;
revoke all on function public.nextvo_push_device_revoke(text) from public, anon;
grant execute on function public.nextvo_push_device_revoke(text) to authenticated;

-- -------------------------------------------------------------------------------------
-- 6. Ringing the phone for the morning and evening briefings
--
-- The briefings already exist and are already gated (quiet hours, dedup, daily cap) by
-- `nextvo_notification_gate` in the cron. What they lacked was a way to *ring*: the
-- briefing went to WhatsApp, not to a phone call. This function turns an allowed
-- briefing into an incoming call session for every admin who has registered a device,
-- using the same per-owner preferences as event calls (incoming calls enabled, daily
-- ceiling, ring length) and the same one-ring-at-a-time rule.
--
-- Service-role only: a signed-in client must not be able to make Zenitsu ring anybody.
-- The message is clamped to 8000 characters because the answered call's opening turn is
-- stored in nextvo_call_turns, whose content check is 1..8000.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_dispatch_briefing_call(
  p_kind text,
  p_message text,
  p_reason text default null
)
returns table(outcome text, target_admin uuid, call_id uuid, detail text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $briefcall$
declare
  v_admin record;
  v_prefs public.nextvo_zenitsu_call_preferences;
  v_calls_today integer;
  v_session public.nextvo_call_sessions;
  v_call_id uuid;
  v_message text := left(trim(coalesce(p_message, '')), 8000);
  v_reason text := coalesce(nullif(left(trim(coalesce(p_reason, '')), 200), ''), 'Zenitsu is calling.');
  v_lagos_day date := (now() at time zone 'Africa/Lagos')::date;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required to dispatch calls' using errcode = '42501';
  end if;

  if p_kind not in ('morning', 'evening') then
    raise exception 'Unknown briefing kind.';
  end if;
  if v_message = '' then
    raise exception 'A briefing message is required.';
  end if;

  -- Only admins with at least one active device need a ring; the phone is the surface
  -- this exists for, and an admin with no registered device keeps receiving the
  -- briefing through the existing channels untouched.
  for v_admin in
    select distinct d.admin_id as admin_id
    from public.nextvo_push_devices d
    where d.active
  loop
    insert into public.nextvo_zenitsu_call_preferences (admin_id) values (v_admin.admin_id)
    on conflict (admin_id) do nothing;
    select * into v_prefs
    from public.nextvo_zenitsu_call_preferences
    where admin_id = v_admin.admin_id;

    if not v_prefs.event_calls_enabled then
      return query select 'suppressed'::text, v_admin.admin_id::uuid, null::uuid, 'disabled'::text;
      continue;
    end if;

    select count(*) into v_calls_today
    from public.nextvo_call_sessions
    where admin_id = v_admin.admin_id
      and direction = 'incoming'
      and status in ('ringing', 'connecting', 'active', 'ended', 'declined', 'missed')
      and (started_at at time zone 'Africa/Lagos')::date = v_lagos_day;

    if v_calls_today >= v_prefs.max_calls_per_day then
      return query select 'suppressed'::text, v_admin.admin_id::uuid, null::uuid, 'day_cap'::text;
      continue;
    end if;

    -- One ring at a time, and never over a call that is already live.
    select * into v_session
    from public.nextvo_call_sessions s
    where s.admin_id = v_admin.admin_id and s.status = 'ringing'
    limit 1;
    if v_session.id is not null then
      return query select 'deferred'::text, v_admin.admin_id::uuid, null::uuid, 'another call is ringing'::text;
      continue;
    end if;

    select * into v_session
    from public.nextvo_call_sessions s
    where s.admin_id = v_admin.admin_id and s.ended_at is null
    limit 1;
    if v_session.id is not null then
      return query select 'suppressed'::text, v_admin.admin_id::uuid, null::uuid, 'a call is already in progress'::text;
      continue;
    end if;

    insert into public.nextvo_call_sessions (
      admin_id, status, direction, ring_reason, opening_message, ring_expires_at
    ) values (
      v_admin.admin_id,
      'ringing',
      'incoming',
      v_reason,
      v_message,
      now() + (v_prefs.ring_seconds || ' seconds')::interval
    )
    returning id into v_call_id;

    return query select 'ringing'::text, v_admin.admin_id::uuid, v_call_id, null::text;
  end loop;
end;
$briefcall$;
revoke all on function public.nextvo_dispatch_briefing_call(text,text,text) from public, anon, authenticated;
grant execute on function public.nextvo_dispatch_briefing_call(text,text,text) to service_role;

-- -------------------------------------------------------------------------------------
-- 7. Reading calls back for the phone
--
-- The web history function (nextvo_call_history) returns the columns the web page needs.
-- The phone's history screen shows incoming versus outgoing calls and a summary per call,
-- so a second read function returns the same rows plus direction, transport, the ring
-- reason and the stored summary. Same scoping rule as the first: auth.uid(), admin only.
--
-- `nextvo_call_detail` returns one call, its full transcript and its summary in a single
-- jsonb value, null when the call is not the caller's. Null rather than an error so a
-- guessed id cannot confirm that it exists.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_history_mobile(
  p_query text default null,
  p_limit integer default 30,
  p_offset integer default 0
)
returns table(
  id uuid,
  status text,
  direction text,
  transport text,
  started_at timestamptz,
  ended_at timestamptz,
  ended_reason text,
  ring_reason text,
  note text,
  turn_count bigint,
  opening_line text,
  summary text,
  follow_ups jsonb
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $mobile_history$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_query text := nullif(trim(coalesce(p_query, '')), '');
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  return query
    select s.id, s.status, s.direction, s.transport, s.started_at, s.ended_at, s.ended_reason,
           s.ring_reason, s.note,
           (select count(*) from public.nextvo_call_turns t where t.session_id = s.id),
           (select t.content from public.nextvo_call_turns t
             where t.session_id = s.id order by t.seq limit 1),
           sum.summary,
           coalesce(sum.follow_ups, '[]'::jsonb)
    from public.nextvo_call_sessions s
    left join public.nextvo_call_summaries sum on sum.session_id = s.id
    where s.admin_id = auth.uid()
      and (
        v_query is null
        or coalesce(s.note, '') ilike '%' || v_query || '%'
        or coalesce(s.ring_reason, '') ilike '%' || v_query || '%'
        or coalesce(sum.summary, '') ilike '%' || v_query || '%'
        or exists (
          select 1 from public.nextvo_call_turns t
          where t.session_id = s.id and t.content ilike '%' || v_query || '%'
        )
      )
    order by s.started_at desc
    limit v_limit offset v_offset;
end;
$mobile_history$;
revoke all on function public.nextvo_call_history_mobile(text,integer,integer) from public, anon;
grant execute on function public.nextvo_call_history_mobile(text,integer,integer) to authenticated;

create or replace function public.nextvo_call_detail(p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $mobile_detail$
declare
  v_session public.nextvo_call_sessions;
  v_summary public.nextvo_call_summaries;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select * into v_session
  from public.nextvo_call_sessions
  where id = p_id and admin_id = auth.uid();

  if v_session.id is null then
    return null;
  end if;

  select * into v_summary
  from public.nextvo_call_summaries
  where session_id = p_id and admin_id = auth.uid();

  return jsonb_build_object(
    'session', jsonb_build_object(
      'id', v_session.id,
      'status', v_session.status,
      'direction', v_session.direction,
      'transport', v_session.transport,
      'started_at', v_session.started_at,
      'ended_at', v_session.ended_at,
      'ended_reason', v_session.ended_reason,
      'ring_reason', v_session.ring_reason,
      'opening_message', v_session.opening_message,
      'note', v_session.note
    ),
    'turns', coalesce((
      select jsonb_agg(jsonb_build_object(
        'seq', t.seq,
        'role', t.role,
        'content', t.content,
        'origin', t.origin,
        'at_seconds', t.at_seconds,
        'created_at', t.created_at
      ) order by t.seq)
      from public.nextvo_call_turns t
      where t.session_id = p_id
    ), '[]'::jsonb),
    'summary', case when v_summary.id is null then null else jsonb_build_object(
      'id', v_summary.id,
      'summary', v_summary.summary,
      'follow_ups', v_summary.follow_ups,
      'provider', v_summary.provider,
      'model', v_summary.model,
      'created_at', v_summary.created_at
    ) end
  );
end;
$mobile_detail$;
revoke all on function public.nextvo_call_detail(uuid) from public, anon;
grant execute on function public.nextvo_call_detail(uuid) to authenticated;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. A call started from the phone is recorded as such.
--    select transport, direction, status from public.nextvo_call_start_mobile(null);
--    -- expect: mobile, outgoing, connecting
--
-- 2. The widened origin accepts a device turn and still refuses a forged server turn.
--    select * from public.nextvo_call_add_turn('<id>', 'owner', 'hello', 'device', null);
--    select * from public.nextvo_call_add_turn('<id>', 'owner', 'hello', 'server', null);
--    -- expect: A caller cannot record an origin of server
--
-- 3. Every transition lands in the event log.
--    select event_type, detail from public.nextvo_call_events where session_id = '<id>' order by id;
--
-- 4. A summary cannot be saved for a live call, and a second save returns the first row.
--
-- 5. Registering a token is admin-only:
--    select * from public.nextvo_push_device_register(repeat('t', 64), 'Pixel', '1.0.0', 'android');
--    -- as a non-admin: Administrator access required
-- -------------------------------------------------------------------------------------
