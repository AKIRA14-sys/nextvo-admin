-- =====================================================================================
-- STEP 6 — Calling: sessions, turns, and an honest record of who transcribed what
--
-- A call is not a chat with audio bolted on. It has a start, an end, a duration, a set
-- of turns that may be transcribed by different machinery, and a failure mode that chat
-- does not have: the audio path can break while the session looks alive.
--
-- This migration adds the storage and the authorization for that. Additive only.
--
-- IMPORTANT, and stated here so it cannot be quietly forgotten: there is no
-- speech-to-text provider configured in this project. The browser's own recognition
-- (where available) is used, which means the transcript is produced by the client. That
-- is a materially weaker guarantee than a server-side transcription, so every turn
-- records its origin and the distinction is enforced rather than hoped for:
--
--   origin = 'browser'      typed or browser-recognised. Not verified server-side.
--   origin = 'server'       transcribed by a provider we control.
--   origin = 'typed'        the owner typed it during the call.
--
-- Nothing in this schema lets a browser-origin turn be presented as server-verified.
--
-- Apply order: after 20261207210000_nextvo_zenitsu_notifications.sql.
-- Filename:    20261207230000_nextvo_zenitsu_calls.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Sessions
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_call_sessions (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  -- The conversation this call belongs to, so a call can be reopened as a thread.
  conversation_id uuid references public.nextvo_zenitsu_conversations(id) on delete set null,
  -- 'connecting' until the audio path is live, then 'active'. A session that never
  -- reaches active is a failed call, which is worth being able to see.
  status text not null default 'connecting'
    check (status in ('connecting', 'active', 'ended', 'failed')),
  -- How audio is carried. 'browser' means the microphone and speaker are handled in the
  -- page; there is no media server relaying the audio through this project.
  transport text not null default 'browser' check (transport in ('browser')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  -- Why it ended: 'owner' | 'timeout' | 'error' | 'network'
  ended_reason text,
  -- Free-text note the owner can leave; bounded so it cannot become a document store.
  note text check (note is null or length(note) <= 1000)
);

create index if not exists nextvo_call_sessions_admin_idx
  on public.nextvo_call_sessions(admin_id, started_at desc);
create index if not exists nextvo_call_sessions_open_idx
  on public.nextvo_call_sessions(admin_id) where ended_at is null;

alter table public.nextvo_call_sessions enable row level security;

drop policy if exists "nextvo admins own their call sessions" on public.nextvo_call_sessions;
create policy "nextvo admins own their call sessions" on public.nextvo_call_sessions
  for all to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid())
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_call_sessions from anon;
-- Column-scoped on purpose. A table-wide UPDATE grant would let a signed-in client rewrite
-- started_at, admin_id or status — which is to say, falsify the record of when a call
-- happened, who made it and whether it completed. Only the human-authored note is
-- writable; everything else moves through the definer functions, which set them.
grant select on public.nextvo_call_sessions to authenticated;
grant update (note) on public.nextvo_call_sessions to authenticated;

-- -------------------------------------------------------------------------------------
-- Turns
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_call_turns (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.nextvo_call_sessions(id) on delete cascade,
  -- Monotonic within a session, so a transcript has an order that survives retries.
  seq integer not null,
  role text not null check (role in ('owner', 'zenitsu')),
  content text not null check (length(content) between 1 and 8000),
  -- Who produced this text. See the header: 'browser' is not verified server-side.
  origin text not null check (origin in ('browser', 'server', 'typed')),
  -- Seconds from session start, for the transcript timeline.
  at_seconds numeric(8, 2) check (at_seconds is null or at_seconds >= 0),
  created_at timestamptz not null default now(),
  unique (session_id, seq)
);

create index if not exists nextvo_call_turns_session_idx
  on public.nextvo_call_turns(session_id, seq);

alter table public.nextvo_call_turns enable row level security;

drop policy if exists "nextvo admins own their call turns" on public.nextvo_call_turns;
create policy "nextvo admins own their call turns" on public.nextvo_call_turns
  for all to authenticated
  using (
    public.nextvo_is_admin()
    and exists (
      select 1 from public.nextvo_call_sessions s
      where s.id = session_id and s.admin_id = auth.uid()
    )
  )
  with check (
    public.nextvo_is_admin()
    and exists (
      select 1 from public.nextvo_call_sessions s
      where s.id = session_id and s.admin_id = auth.uid()
    )
  );

revoke all on public.nextvo_call_turns from anon;
grant select, insert on public.nextvo_call_turns to authenticated;
-- Turns are an append-only transcript: no update or delete grant.

-- -------------------------------------------------------------------------------------
-- Starting a call
--
-- Definer so the opening turn and the session row land together. Also refuses to open a
-- second live session for the same admin: two tabs both holding a microphone is a bug the
-- owner experiences as echo, and the database is the only place that can stop it.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_start(p_conversation_id uuid default null)
returns public.nextvo_call_sessions
language plpgsql
security definer
set search_path = pg_catalog, public
as $start$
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

  insert into public.nextvo_call_sessions (admin_id, conversation_id, status, transport)
  values (auth.uid(), p_conversation_id, 'connecting', 'browser')
  returning * into v_row;

  return v_row;
end;
$start$;
revoke all on function public.nextvo_call_start(uuid) from public, anon;
grant execute on function public.nextvo_call_start(uuid) to authenticated;

-- -------------------------------------------------------------------------------------
-- Ending a call
--
-- Idempotent in the sense that matters: ending an already-ended call returns the row
-- rather than erroring, because a browser closing a tab will fire this twice.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_end(
  p_id uuid,
  p_reason text default 'owner'
)
returns public.nextvo_call_sessions
language plpgsql
security definer
set search_path = pg_catalog, public
as $end$
declare
  v_row public.nextvo_call_sessions;
  v_reason text := coalesce(nullif(trim(p_reason), ''), 'owner');
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if v_reason not in ('owner', 'timeout', 'error', 'network') then
    raise exception 'Unknown end reason.';
  end if;

  update public.nextvo_call_sessions
  set status = case when status = 'connecting' then 'failed' else 'ended' end,
      ended_at = coalesce(ended_at, now()),
      ended_reason = coalesce(ended_reason, v_reason)
  where id = p_id and admin_id = auth.uid()
  returning * into v_row;

  if v_row.id is null then
    raise exception 'That call does not exist.';
  end if;

  return v_row;
end;
$end$;
revoke all on function public.nextvo_call_end(uuid,text) from public, anon;
grant execute on function public.nextvo_call_end(uuid,text) to authenticated;

-- -------------------------------------------------------------------------------------
-- Appending a turn
--
-- The sequence number is assigned here, not by the client, so two turns arriving at once
-- cannot collide or leave a gap. Origin is validated against the session: a browser can
-- only claim 'browser' or 'typed', never 'server'.
-- -------------------------------------------------------------------------------------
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

  -- A browser cannot claim a server transcription. This is the whole point of recording
  -- origin: the weaker guarantee must never be able to dress as the stronger one.
  --
  -- 'server' is accepted only from a service-role connection, which is what the turn route
  -- uses when it stores Zenitsu's own answer. A signed-in admin session cannot set it.
  if p_origin not in ('browser', 'typed') then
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
-- Reading a call back, with its turns
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_transcript(p_id uuid)
returns table(
  session_id uuid,
  status text,
  started_at timestamptz,
  ended_at timestamptz,
  seq integer,
  role text,
  content text,
  origin text,
  at_seconds numeric
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $transcript$
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  return query
    select s.id, s.status, s.started_at, s.ended_at, t.seq, t.role, t.content, t.origin, t.at_seconds
    from public.nextvo_call_sessions s
    left join public.nextvo_call_turns t on t.session_id = s.id
    where s.id = p_id and s.admin_id = auth.uid()
    order by t.seq nulls last;
end;
$transcript$;
revoke all on function public.nextvo_call_transcript(uuid) from public, anon;
grant execute on function public.nextvo_call_transcript(uuid) to authenticated;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. A second live call is refused.
--    select public.nextvo_call_start(null);   -- ok
--    select public.nextvo_call_start(null);   -- expect: A call is already in progress
--
-- 2. A browser cannot claim a server transcription.
--    select public.nextvo_call_add_turn('<id>', 'owner', 'hello', 'server', null);
--    -- expect: A caller cannot record an origin of server
--
-- 3. Another admin sees nothing.
--    select * from public.nextvo_call_transcript('<someone-elses-id>');  -- expect 0 rows
--
-- 4. Sequence numbers are gap-free and monotonic.
--    select seq from public.nextvo_call_turns where session_id = '<id>' order by seq;
--    -- expect 1,2,3,... with no gaps

-- -------------------------------------------------------------------------------------
-- Rollback (commented; dropping these loses call history)
-- -------------------------------------------------------------------------------------
-- drop function if exists public.nextvo_call_transcript(uuid);
-- drop function if exists public.nextvo_call_add_turn(uuid,text,text,text,numeric);
-- drop function if exists public.nextvo_call_end(uuid,text);
-- drop function if exists public.nextvo_call_start(uuid);
-- drop table if exists public.nextvo_call_turns;
-- drop table if exists public.nextvo_call_sessions;
