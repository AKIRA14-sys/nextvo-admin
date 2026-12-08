-- =====================================================================================
-- STEP 8 — Call history, security and isolation
--
-- Step 6 stored calls and turns. This adds the things that make that storage safe to live
-- with over time:
--
--   1. A readable history with search, paged rather than dumped.
--   2. A sweep for calls abandoned without an end — a browser that crashed left a session
--      open, and an open session blocks that admin from starting another forever.
--   3. An export, so the owner's own data is not hostage to this UI.
--   4. Isolation checks written as SQL, not as prose. A transcript must be unreachable
--      across admins by any path, including a guessed id.
--
-- Additive: two functions and one index. No table, column or policy is altered here
-- except the column-scoped grant already applied in the Step 6 file.
--
-- Apply order: after 20261207230000_nextvo_zenitsu_calls.sql.
-- Filename:    20261207233000_nextvo_call_history_security.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- History, paged and searchable
--
-- The list needs the turn count and the opening line, which means an aggregate — so it is
-- a function rather than a PostgREST select with a join. It is also the only place the
-- "recent calls" ordering is defined, so the page and any future export agree.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_history(
  p_query text default null,
  p_limit integer default 30,
  p_offset integer default 0
)
returns table(
  id uuid,
  status text,
  started_at timestamptz,
  ended_at timestamptz,
  ended_reason text,
  note text,
  turn_count bigint,
  opening_line text
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $history$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_query text := nullif(trim(coalesce(p_query, '')), '');
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  return query
    select s.id, s.status, s.started_at, s.ended_at, s.ended_reason, s.note,
           (select count(*) from public.nextvo_call_turns t where t.session_id = s.id),
           (select t.content from public.nextvo_call_turns t
             where t.session_id = s.id order by t.seq limit 1)
    from public.nextvo_call_sessions s
    where s.admin_id = auth.uid()
      and (
        v_query is null
        /* Search covers the note and the transcript, because "which call did we discuss
           the blender supplier" is the actual question being asked. */
        or coalesce(s.note, '') ilike '%' || v_query || '%'
        or exists (
          select 1 from public.nextvo_call_turns t
          where t.session_id = s.id and t.content ilike '%' || v_query || '%'
        )
      )
    order by s.started_at desc
    limit v_limit offset v_offset;
end;
$history$;
revoke all on function public.nextvo_call_history(text,integer,integer) from public, anon;
grant execute on function public.nextvo_call_history(text,integer,integer) to authenticated;

-- -------------------------------------------------------------------------------------
-- Abandoned sessions
--
-- A browser that crashed, a laptop that slept, a tab closed by the OS: the session row
-- stays open, and the one-live-call rule then blocks that admin from ever starting
-- another. The sweep closes anything older than the call cap plus a grace period.
--
-- This is the failure the cap already anticipates (a call cannot exceed 15 minutes), so a
-- session still open after 20 is not in progress — it is leftover.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_sweep_abandoned(p_grace_minutes integer default 20)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $sweep$
declare
  v_grace integer := least(greatest(coalesce(p_grace_minutes, 20), 16), 1440);
  v_count integer := 0;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  with swept as (
    update public.nextvo_call_sessions
    -- 'failed' when the call never became live, 'ended' when it did and then went quiet:
    -- both are true statements about what happened, and they differ.
    set status = case when status = 'connecting' then 'failed' else 'ended' end,
        ended_at = now(),
        ended_reason = coalesce(ended_reason, 'timeout')
    where admin_id = auth.uid()
      and ended_at is null
      and started_at < now() - (v_grace || ' minutes')::interval
    returning id
  )
  select count(*) into v_count from swept;

  return v_count;
end;
$sweep$;
revoke all on function public.nextvo_call_sweep_abandoned(integer) from public, anon;
grant execute on function public.nextvo_call_sweep_abandoned(integer) to authenticated;

-- -------------------------------------------------------------------------------------
-- Export
--
-- The owner's calls are the owner's data. An export that only exists as a UI feature is
-- not an export; this returns JSON the owner can keep, and it is scoped to one admin.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_call_export(p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $export$
declare
  v_session public.nextvo_call_sessions;
  v_turns jsonb;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select * into v_session
  from public.nextvo_call_sessions
  where id = p_id and admin_id = auth.uid();

  -- A guessed id and a nonexistent one are the same answer: neither confirms the other
  -- admin ever had a call.
  if v_session.id is null then
    raise exception 'That call does not exist.';
  end if;

  select coalesce(jsonb_agg(t order by t.seq), '[]'::jsonb) into v_turns
  from (
    select seq, role, content, origin, at_seconds, created_at
    from public.nextvo_call_turns where session_id = p_id
  ) t;

  return jsonb_build_object(
    'exported_at', now(),
    'timezone', 'Africa/Lagos',
    'session', jsonb_build_object(
      'id', v_session.id,
      'status', v_session.status,
      'transport', v_session.transport,
      'started_at', v_session.started_at,
      'ended_at', v_session.ended_at,
      'ended_reason', v_session.ended_reason,
      'note', v_session.note
    ),
    'turns', v_turns,
    -- Stated in the export itself, because an export outlives the screen that explained it.
    'provenance', jsonb_build_object(
      'browser', 'Text produced by the browser; not independently verified.',
      'typed', 'Typed by the owner during the call.',
      'server', 'Produced by this server; not speech transcribed from audio.'
    )
  );
end;
$export$;
revoke all on function public.nextvo_call_export(uuid) from public, anon;
grant execute on function public.nextvo_call_export(uuid) to authenticated;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. History is scoped: as admin A, B's calls must not appear.
--    select count(*) from public.nextvo_call_history(null, 100, 0);  -- only your own
--
-- 2. An abandoned session is swept rather than blocking forever.
--    select public.nextvo_call_sweep_abandoned(20);
--
-- 3. Export refuses another admin's id with the same message as a nonexistent one.
--    select public.nextvo_call_export('<someone-elses-id>');  -- expect: That call does not exist.
--
-- 4. The note is the only client-writable column.
--    update public.nextvo_call_sessions set status = 'ended' where id = '<id>';
--    -- expect: permission denied for table nextvo_call_sessions

-- -------------------------------------------------------------------------------------
-- Rollback (commented; these are read-mostly functions, nothing is lost by dropping them)
-- -------------------------------------------------------------------------------------
-- drop function if exists public.nextvo_call_export(uuid);
-- drop function if exists public.nextvo_call_sweep_abandoned(integer);
-- drop function if exists public.nextvo_call_history(text,integer,integer);
