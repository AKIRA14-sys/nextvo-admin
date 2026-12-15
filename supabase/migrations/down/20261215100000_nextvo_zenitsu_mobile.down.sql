-- =====================================================================================
-- Rollback for 20261215100000_nextvo_zenitsu_mobile.sql
--
-- Not applied by Supabase (it lives outside the migrations directory). Run it only when
-- the mobile backend additions are being removed on purpose. It drops the objects the
-- migration created, restores the two checks and the turn function to their previous
-- definitions, and touches no call session, turn, conversation or approval.
--
-- Verified by tests/sql/db-mobile.test.ts, which applies the migrations, executes this
-- file, and asserts the objects are gone before re-applying the up file.
-- =====================================================================================

begin;

drop function if exists public.nextvo_call_detail(uuid);
drop function if exists public.nextvo_call_history_mobile(text,integer,integer);
drop function if exists public.nextvo_dispatch_briefing_call(text,text,text);

drop trigger if exists nextvo_call_events_record on public.nextvo_call_sessions;
drop function if exists public.nextvo_record_call_event();

drop function if exists public.nextvo_push_device_revoke(text);
drop function if exists public.nextvo_push_device_register(text,text,text,text);
drop policy if exists "nextvo admins read their push devices" on public.nextvo_push_devices;
drop table if exists public.nextvo_push_devices;

drop function if exists public.nextvo_call_summary_save(uuid,text,jsonb,text,text);
drop policy if exists "nextvo admins read their call summaries" on public.nextvo_call_summaries;
drop table if exists public.nextvo_call_summaries;

drop policy if exists "nextvo admins read their call events" on public.nextvo_call_events;
drop table if exists public.nextvo_call_events;

drop function if exists public.nextvo_call_start_mobile(uuid);

alter table public.nextvo_call_turns
  drop constraint if exists nextvo_call_turns_origin_check;
alter table public.nextvo_call_turns
  add constraint nextvo_call_turns_origin_check
  check (origin in ('browser', 'server', 'typed'));

alter table public.nextvo_call_sessions
  drop constraint if exists nextvo_call_sessions_transport_check;
alter table public.nextvo_call_sessions
  add constraint nextvo_call_sessions_transport_check
  check (transport in ('browser'));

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

  if v_session.status = 'connecting' then
    update public.nextvo_call_sessions set status = 'active' where id = p_session_id;
  end if;

  return v_row;
end;
$turn$;
revoke all on function public.nextvo_call_add_turn(uuid,text,text,text,numeric) from public, anon;
grant execute on function public.nextvo_call_add_turn(uuid,text,text,text,numeric) to authenticated, service_role;

commit;
