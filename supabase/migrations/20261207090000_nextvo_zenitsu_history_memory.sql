-- =====================================================================================
-- Zenitsu Step 1: permanent conversation history, memory, and export.
--
-- SAFETY CONTRACT FOR THIS FILE
--
-- * Purely additive. No DROP TABLE, no DROP COLUMN, no TRUNCATE, no DELETE.
-- * No conversation, message, approval or usage row is modified or removed.
-- * Every new column is nullable or has a default, so existing rows stay valid.
-- * Idempotent: `if not exists` / `create or replace` throughout, so re-running is safe.
-- * Every new table is admin-only. No anon grant appears anywhere in this file.
-- * This file has NOT been applied. It is generated for review.
--
-- ROLLBACK (only if a human decides to revert; see the bottom of this file).
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. Conversations: archiving, cheap ordering, and counts
--
-- Archiving is a separate nullable timestamp, not a status column and emphatically not a
-- delete. "Archived" means "not in the default list". Nothing is removed, and restoring
-- is setting it back to null.
--
-- last_message_at and message_count are maintained by triggers below. They exist so the
-- history sidebar can be rendered from one small indexed query instead of counting
-- messages per conversation on every page load.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_zenitsu_conversations
  add column if not exists archived_at timestamptz,
  add column if not exists last_message_at timestamptz,
  add column if not exists message_count integer not null default 0;

comment on column public.nextvo_zenitsu_conversations.archived_at is
  'Null means active. A timestamp means archived: hidden from the default list, never deleted.';

-- Backfill from what already exists, so the sidebar is correct on day one.
-- Only touches the two new columns; no existing value is changed.
update public.nextvo_zenitsu_conversations c
set last_message_at = coalesce(m.last_at, c.updated_at),
    message_count = coalesce(m.total, 0)
from (
  select conversation_id,
         max(created_at) as last_at,
         count(*)::integer as total
  from public.nextvo_zenitsu_messages
  group by conversation_id
) m
where m.conversation_id = c.id
  and c.message_count = 0;

-- Conversations with no messages still need a sort key.
update public.nextvo_zenitsu_conversations
set last_message_at = updated_at
where last_message_at is null;

-- The sidebar query: this admin's conversations, newest first, optionally by archive state.
create index if not exists nextvo_zenitsu_conversations_recent_idx
  on public.nextvo_zenitsu_conversations(admin_id, archived_at, last_message_at desc nulls last);

-- -------------------------------------------------------------------------------------
-- 2. Message search
--
-- A GIN index over a generated tsvector. Generated rather than trigger-maintained so it
-- cannot drift from the content, and 'simple' rather than 'english' because product names
-- in this catalogue are not english words and stemming mangles them.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_zenitsu_messages
  add column if not exists search_vector tsvector
  generated always as (to_tsvector('simple', coalesce(content, ''))) stored;

create index if not exists nextvo_zenitsu_messages_search_idx
  on public.nextvo_zenitsu_messages using gin (search_vector);

-- Newest-first paging within a conversation.
create index if not exists nextvo_zenitsu_messages_paging_idx
  on public.nextvo_zenitsu_messages(conversation_id, created_at desc, id desc);

-- -------------------------------------------------------------------------------------
-- 3. Counters maintained by trigger
--
-- Kept in the database rather than in the route so a message inserted by any path
-- (route, backfill, future worker) keeps the counters honest. A counter maintained by
-- application code is a counter that is eventually wrong.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_zenitsu_touch_conversation()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'INSERT' then
    update public.nextvo_zenitsu_conversations
    set message_count = message_count + 1,
        last_message_at = greatest(coalesce(last_message_at, new.created_at), new.created_at),
        updated_at = greatest(updated_at, new.created_at)
    where id = new.conversation_id;
    return new;
  end if;

  -- DELETE exists only for an explicitly requested whole-conversation delete, which
  -- removes the conversation too, so there is nothing left to recount.
  return coalesce(new, old);
end;
$$;

drop trigger if exists nextvo_zenitsu_message_touch on public.nextvo_zenitsu_messages;
create trigger nextvo_zenitsu_message_touch
  after insert on public.nextvo_zenitsu_messages
  for each row execute function public.nextvo_zenitsu_touch_conversation();

-- -------------------------------------------------------------------------------------
-- 4. Memory
--
-- Memory is what makes Zenitsu stop behaving as though every conversation is the first.
-- The design decisions that matter:
--
-- * Only four kinds exist, and all four are things the owner stated or decided. There is
--   no "fact the model inferred" kind, because an inference that becomes permanent is how
--   an assistant starts confidently repeating something that was never true.
--
-- * source_conversation_id is kept so every memory can be traced to the exchange that
--   produced it. A memory with no origin is not trustworthy enough to inject into a
--   prompt.
--
-- * superseded_by implements correction rather than deletion. When the owner changes
--   their mind ("actually, use 15% not 10%"), the old memory is superseded and stops
--   being retrieved, but the history of what was believed stays intact.
--
-- * confidence is stored because a preference stated once is weaker evidence than one
--   stated five times, and retrieval can order by it.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_memories (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('preference', 'decision', 'pending_task', 'business_note')),
  content text not null check (length(trim(content)) between 3 and 500),
  /* Where this came from. Nullable only for a memory the owner enters manually. */
  source_conversation_id uuid references public.nextvo_zenitsu_conversations(id) on delete set null,
  source_message_id bigint references public.nextvo_zenitsu_messages(id) on delete set null,
  confidence real not null default 0.6 check (confidence >= 0 and confidence <= 1),
  /* Set when a newer memory replaces this one. Superseded memories are never retrieved. */
  superseded_by uuid references public.nextvo_zenitsu_memories(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_memories_active_idx
  on public.nextvo_zenitsu_memories(admin_id, created_at desc)
  where superseded_by is null;

comment on table public.nextvo_zenitsu_memories is
  'Owner-stated preferences, decisions, pending tasks and business notes. Never model-inferred facts.';

alter table public.nextvo_zenitsu_memories enable row level security;

drop policy if exists "nextvo admins read own memories" on public.nextvo_zenitsu_memories;
create policy "nextvo admins read own memories" on public.nextvo_zenitsu_memories
  for select to authenticated
  using (admin_id = auth.uid() and public.nextvo_is_admin());

drop policy if exists "nextvo admins write own memories" on public.nextvo_zenitsu_memories;
create policy "nextvo admins write own memories" on public.nextvo_zenitsu_memories
  for insert to authenticated
  with check (admin_id = auth.uid() and public.nextvo_is_admin());

/* Correction is an update, so update is granted — but only on the columns that make
   sense to correct. `admin_id`, `source_*` and `created_at` are not in the grant, so a
   memory cannot be reassigned to another admin or have its provenance rewritten. */
drop policy if exists "nextvo admins correct own memories" on public.nextvo_zenitsu_memories;
create policy "nextvo admins correct own memories" on public.nextvo_zenitsu_memories
  for update to authenticated
  using (admin_id = auth.uid() and public.nextvo_is_admin())
  with check (admin_id = auth.uid() and public.nextvo_is_admin());

revoke all on public.nextvo_zenitsu_memories from anon;
grant select, insert on public.nextvo_zenitsu_memories to authenticated;
grant update (content, confidence, superseded_by, updated_at) on public.nextvo_zenitsu_memories to authenticated;

-- -------------------------------------------------------------------------------------
-- 5. Conversation operations
--
-- All definer functions so that "who may do this" is answered in one place, and every
-- one re-checks ownership and admin rights. A conversation id on its own is never
-- sufficient authority: each function verifies admin_id = auth.uid().
-- -------------------------------------------------------------------------------------

/** Newest-first page of this admin's conversations. */
create or replace function public.nextvo_zenitsu_list_conversations(
  p_archived boolean default false,
  p_search text default null,
  p_limit integer default 30,
  p_offset integer default 0
)
returns table (
  id uuid,
  title text,
  created_at timestamptz,
  updated_at timestamptz,
  last_message_at timestamptz,
  message_count integer,
  archived_at timestamptz,
  snippet text
)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_search text := nullif(trim(coalesce(p_search, '')), '');
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  return query
    select c.id,
           c.title,
           c.created_at,
           c.updated_at,
           c.last_message_at,
           c.message_count,
           c.archived_at,
           /* First matching message, for a search result the owner can recognise. */
           case
             when v_search is null then null
             else (
               select left(m.content, 160)
               from public.nextvo_zenitsu_messages m
               where m.conversation_id = c.id
                 and m.search_vector @@ websearch_to_tsquery('simple', v_search)
               order by m.created_at asc
               limit 1
             )
           end
    from public.nextvo_zenitsu_conversations c
    where c.admin_id = auth.uid()
      and (case when p_archived then c.archived_at is not null else c.archived_at is null end)
      and (
        v_search is null
        or c.title ilike '%' || v_search || '%'
        or exists (
          select 1 from public.nextvo_zenitsu_messages m
          where m.conversation_id = c.id
            and m.search_vector @@ websearch_to_tsquery('simple', v_search)
        )
      )
    order by c.last_message_at desc nulls last, c.created_at desc
    limit v_limit offset v_offset;
end;
$$;

/** One page of messages. `p_before_id` pages backwards for long conversations. */
create or replace function public.nextvo_zenitsu_get_messages(
  p_conversation_id uuid,
  p_limit integer default 40,
  p_before_id bigint default null
)
returns table (
  id bigint,
  role text,
  content text,
  provider text,
  model text,
  created_at timestamptz
)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 40), 1), 200);
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.nextvo_zenitsu_conversations c
    where c.id = p_conversation_id and c.admin_id = auth.uid()
  ) then
    raise exception 'That conversation does not exist.' using errcode = '42501';
  end if;

  return query
    select m.id, m.role, m.content, m.provider, m.model, m.created_at
    from public.nextvo_zenitsu_messages m
    where m.conversation_id = p_conversation_id
      and (p_before_id is null or m.id < p_before_id)
    order by m.id desc
    limit v_limit;
end;
$$;

/** Rename. Refuses another admin's conversation. */
create or replace function public.nextvo_zenitsu_rename_conversation(p_id uuid, p_title text)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_title text := left(trim(coalesce(p_title, '')), 120);
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if length(v_title) < 1 then
    raise exception 'A title cannot be empty.';
  end if;

  update public.nextvo_zenitsu_conversations
  set title = v_title
  where id = p_id and admin_id = auth.uid();

  if not found then
    raise exception 'That conversation does not exist.' using errcode = '42501';
  end if;
  return v_title;
end;
$$;

/** Archive or restore. Never deletes. */
create or replace function public.nextvo_zenitsu_archive_conversation(p_id uuid, p_archived boolean)
returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_value timestamptz := case when p_archived then now() else null end;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.nextvo_zenitsu_conversations
  set archived_at = v_value
  where id = p_id and admin_id = auth.uid();

  if not found then
    raise exception 'That conversation does not exist.' using errcode = '42501';
  end if;
  return v_value;
end;
$$;

/**
 * Delete one conversation, permanently.
 *
 * Deliberately NOT wired to any UI. Requirement 1.4 says archiving must not mean
 * deletion and that permanent deletion needs an explicit administrator action with
 * confirmation. Keeping the capability behind a named function means that if it is ever
 * exposed, it is exposed as a deliberate decision rather than a side effect of archiving.
 */
create or replace function public.nextvo_zenitsu_delete_conversation(p_id uuid, p_confirm_title text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_title text;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select title into v_title
  from public.nextvo_zenitsu_conversations
  where id = p_id and admin_id = auth.uid();

  if v_title is null then
    raise exception 'That conversation does not exist.' using errcode = '42501';
  end if;

  /* Typing the title back is the confirmation. A boolean would be too easy to send from
     a script or a stale button. */
  if trim(coalesce(p_confirm_title, '')) <> v_title then
    raise exception 'Type the conversation title exactly to confirm deletion.';
  end if;

  delete from public.nextvo_zenitsu_conversations where id = p_id and admin_id = auth.uid();
end;
$$;

/** Everything about one conversation plus all its messages, for export. */
create or replace function public.nextvo_zenitsu_export_conversation(p_id uuid)
returns jsonb
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_row public.nextvo_zenitsu_conversations;
  v_messages jsonb;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select * into v_row
  from public.nextvo_zenitsu_conversations c
  where c.id = p_id and c.admin_id = auth.uid();

  if v_row.id is null then
    raise exception 'That conversation does not exist.' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'role', m.role, 'content', m.content,
           'provider', m.provider, 'model', m.model, 'created_at', m.created_at
         ) order by m.id), '[]'::jsonb)
  into v_messages
  from public.nextvo_zenitsu_messages m
  where m.conversation_id = p_id;

  return jsonb_build_object(
    'exported_at', now(),
    'conversation', jsonb_build_object(
      'id', v_row.id, 'title', v_row.title,
      'created_at', v_row.created_at, 'updated_at', v_row.updated_at,
      'archived_at', v_row.archived_at, 'message_count', v_row.message_count
    ),
    'messages', v_messages
  );
end;
$$;

/** Every conversation for this admin, for a full backup. Newest first, message count included. */
create or replace function public.nextvo_zenitsu_export_all()
returns jsonb
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t.created_at), '[]'::jsonb)
  from (
    select c.id, c.title, c.created_at, c.updated_at, c.archived_at, c.message_count,
           coalesce(
             (select jsonb_agg(jsonb_build_object('role', m.role, 'content', m.content, 'created_at', m.created_at) order by m.id)
              from public.nextvo_zenitsu_messages m
              where m.conversation_id = c.id),
             '[]'::jsonb
           ) as messages
    from public.nextvo_zenitsu_conversations c
    where c.admin_id = auth.uid()
  ) t
  where public.nextvo_is_admin();
$$;

revoke all on function public.nextvo_zenitsu_list_conversations(boolean, text, integer, integer) from public, anon;
revoke all on function public.nextvo_zenitsu_get_messages(uuid, integer, bigint) from public, anon;
revoke all on function public.nextvo_zenitsu_rename_conversation(uuid, text) from public, anon;
revoke all on function public.nextvo_zenitsu_archive_conversation(uuid, boolean) from public, anon;
revoke all on function public.nextvo_zenitsu_delete_conversation(uuid, text) from public, anon;
revoke all on function public.nextvo_zenitsu_export_conversation(uuid) from public, anon;
revoke all on function public.nextvo_zenitsu_export_all() from public, anon;

grant execute on function public.nextvo_zenitsu_list_conversations(boolean, text, integer, integer) to authenticated;
grant execute on function public.nextvo_zenitsu_get_messages(uuid, integer, bigint) to authenticated;
grant execute on function public.nextvo_zenitsu_rename_conversation(uuid, text) to authenticated;
grant execute on function public.nextvo_zenitsu_archive_conversation(uuid, boolean) to authenticated;
grant execute on function public.nextvo_zenitsu_delete_conversation(uuid, text) to authenticated;
grant execute on function public.nextvo_zenitsu_export_conversation(uuid) to authenticated;
grant execute on function public.nextvo_zenitsu_export_all() to authenticated;

-- -------------------------------------------------------------------------------------
-- 6. Grants on the new conversation columns
--
-- `archived_at`, `last_message_at` and `message_count` are written by the functions and
-- triggers above, not by direct table writes, so no extra UPDATE grant is needed.
-- -------------------------------------------------------------------------------------

commit;

-- =====================================================================================
-- VERIFICATION, to run after applying:
--
--   -- existing data must be untouched
--   select count(*) from public.nextvo_zenitsu_conversations;
--   select count(*) from public.nextvo_zenitsu_messages;
--
--   -- counters backfilled
--   select id, message_count, last_message_at from public.nextvo_zenitsu_conversations limit 5;
--
--   -- RLS on the new table
--   select relrowsecurity from pg_class where relname = 'nextvo_zenitsu_memories';  -- true
--
--   -- anon must have nothing
--   select has_table_privilege('anon', 'public.nextvo_zenitsu_memories', 'select');  -- false
--   select has_function_privilege('anon', 'public.nextvo_zenitsu_list_conversations(boolean,text,integer,integer)', 'execute');  -- false
--
-- ROLLBACK, if a human decides to revert (destructive only for the new objects; the
-- backfilled counters and search_vector column would also be dropped):
--
--   drop function if exists public.nextvo_zenitsu_export_all();
--   drop function if exists public.nextvo_zenitsu_export_conversation(uuid);
--   drop function if exists public.nextvo_zenitsu_delete_conversation(uuid, text);
--   drop function if exists public.nextvo_zenitsu_archive_conversation(uuid, boolean);
--   drop function if exists public.nextvo_zenitsu_rename_conversation(uuid, text);
--   drop function if exists public.nextvo_zenitsu_get_messages(uuid, integer, bigint);
--   drop function if exists public.nextvo_zenitsu_list_conversations(boolean, text, integer, integer);
--   drop trigger if exists nextvo_zenitsu_message_touch on public.nextvo_zenitsu_messages;
--   drop function if exists public.nextvo_zenitsu_touch_conversation();
--   drop table if exists public.nextvo_zenitsu_memories;
--   alter table public.nextvo_zenitsu_messages drop column if exists search_vector;
--   alter table public.nextvo_zenitsu_conversations
--     drop column if exists archived_at,
--     drop column if exists last_message_at,
--     drop column if exists message_count;
-- =====================================================================================
