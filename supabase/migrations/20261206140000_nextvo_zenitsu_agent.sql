-- =====================================================================================
-- Zenitsu: conversations, messages, approvals and AI usage.
--
-- Design notes worth keeping with the schema:
--
-- * Every table is admin-only. There is no `anon` grant anywhere in this file, and the
--   policies check `nextvo_is_admin()` rather than merely requiring a session — a
--   customer account must not be able to read the owner's business conversations even
--   if the table is reachable through PostgREST.
--
-- * `nextvo_ai_usage` records every provider attempt, including failures. The failure
--   rows are the ones that answer "why was this slow" and "why did it stop working".
--
-- * Approval requests store what was asked for and what happened. The `status` values
--   are constrained so an action cannot reach an invented state such as "approved-ish".
--
-- * Nothing here grants a write path to an agent. Approvals are decided by a signed-in
--   admin through an RPC, not by the model that raised them.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- Conversations
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_conversations (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New conversation',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_conversations_admin_idx
  on public.nextvo_zenitsu_conversations(admin_id, updated_at desc);

create table if not exists public.nextvo_zenitsu_messages (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references public.nextvo_zenitsu_conversations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  /* Which provider actually answered. Recorded because the model that answers is not
     always the model that was asked for once fallback runs. */
  provider text,
  model text,
  created_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_messages_conversation_idx
  on public.nextvo_zenitsu_messages(conversation_id, created_at);

-- -------------------------------------------------------------------------------------
-- Approvals
--
-- The assistant may raise a request. Only a signed-in admin may decide it. The decision
-- is recorded with who decided and when, so "who approved this purchase" always has an
-- answer.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_approvals (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  summary text not null,
  reason text not null default '',
  estimated_cost_ngn numeric(12, 2),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'expired')),
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null,
  decision_note text,
  /* Filled in by whatever performs the approved action, after it actually runs. */
  executed_at timestamptz,
  execution_result text
);

create index if not exists nextvo_zenitsu_approvals_status_idx
  on public.nextvo_zenitsu_approvals(status, requested_at desc);

-- -------------------------------------------------------------------------------------
-- AI usage
--
-- One row per provider attempt. Deliberately not one row per request: a request that
-- fell back twice has three attempts and the two failures are the interesting ones.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_ai_usage (
  id bigint generated always as identity primary key,
  agent text not null check (agent in ('zenitsu', 'nezuko', 'system')),
  task text not null,
  provider text not null,
  model text not null,
  cost_class text not null check (cost_class in ('free', 'paid')),
  ok boolean not null,
  failure text,
  status integer,
  latency_ms integer not null,
  created_at timestamptz not null default now()
);

create index if not exists nextvo_ai_usage_created_idx on public.nextvo_ai_usage(created_at desc);
create index if not exists nextvo_ai_usage_agent_task_idx on public.nextvo_ai_usage(agent, task, created_at desc);

-- Daily budget lookups. The gateway asks "how many of this task today", and this index
-- is what keeps that answer cheap as the table grows.
create index if not exists nextvo_ai_usage_budget_idx
  on public.nextvo_ai_usage(task, created_at) where ok = true;

-- -------------------------------------------------------------------------------------
-- Product sales, aggregated in the database
--
-- The chat tool used to page through order_items and stop at 2,000 rows, which silently
-- undercounts as the store grows - the same class of bug the analytics page had before
-- nextvo_admin_order_totals. Aggregating in SQL means the answer does not depend on how
-- much data fits in one response.
--
-- Counted by units and gross line value, not by verified payment: an item that was
-- ordered and not yet paid for still moved out of stock. The caller labels it as gross.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_admin_top_products(p_start timestamptz, p_end timestamptz, p_limit integer)
returns table(product_name text, units_sold bigint, gross_ngn numeric)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return query
    select i.product_name, sum(i.quantity)::bigint, sum(i.line_total_ngn)::numeric
    from public.order_items i
    join public.orders o on o.id = i.order_id
    where o.created_at >= p_start and o.created_at < p_end
      -- Cancelled orders are not sales. Everything else counts, and the response says so.
      and coalesce(o.status, '') <> 'cancelled'
    group by i.product_name
    order by 3 desc, 2 desc
    limit greatest(coalesce(p_limit, 10), 1);
end;
$$;
revoke all on function public.nextvo_admin_top_products(timestamptz,timestamptz,integer) from public, anon;
grant execute on function public.nextvo_admin_top_products(timestamptz,timestamptz,integer) to authenticated;

-- -------------------------------------------------------------------------------------
-- Row level security
-- -------------------------------------------------------------------------------------
alter table public.nextvo_zenitsu_conversations enable row level security;
alter table public.nextvo_zenitsu_messages enable row level security;
alter table public.nextvo_zenitsu_approvals enable row level security;
alter table public.nextvo_ai_usage enable row level security;

-- Conversations and messages belong to the admin who owns them, and only an admin.
drop policy if exists "nextvo admins read own conversations" on public.nextvo_zenitsu_conversations;
create policy "nextvo admins read own conversations" on public.nextvo_zenitsu_conversations
  for select to authenticated
  using (admin_id = auth.uid() and public.nextvo_is_admin());

drop policy if exists "nextvo admins write own conversations" on public.nextvo_zenitsu_conversations;
create policy "nextvo admins write own conversations" on public.nextvo_zenitsu_conversations
  for insert to authenticated
  with check (admin_id = auth.uid() and public.nextvo_is_admin());

drop policy if exists "nextvo admins read own messages" on public.nextvo_zenitsu_messages;
create policy "nextvo admins read own messages" on public.nextvo_zenitsu_messages
  for select to authenticated
  using (
    public.nextvo_is_admin()
    and exists (
      select 1 from public.nextvo_zenitsu_conversations c
      where c.id = nextvo_zenitsu_messages.conversation_id and c.admin_id = auth.uid()
    )
  );

drop policy if exists "nextvo admins append own messages" on public.nextvo_zenitsu_messages;
create policy "nextvo admins append own messages" on public.nextvo_zenitsu_messages
  for insert to authenticated
  with check (
    public.nextvo_is_admin()
    and exists (
      select 1 from public.nextvo_zenitsu_conversations c
      where c.id = nextvo_zenitsu_messages.conversation_id and c.admin_id = auth.uid()
    )
  );

-- Approvals and usage are shared across admins: one owner may have two admin accounts
-- and both should see the same queue.
drop policy if exists "nextvo admins read approvals" on public.nextvo_zenitsu_approvals;
create policy "nextvo admins read approvals" on public.nextvo_zenitsu_approvals
  for select to authenticated using (public.nextvo_is_admin());

drop policy if exists "nextvo admins read ai usage" on public.nextvo_ai_usage;
create policy "nextvo admins read ai usage" on public.nextvo_ai_usage
  for select to authenticated using (public.nextvo_is_admin());

-- Approvals are never inserted or decided through PostgREST. Insertion happens from the
-- tool layer with a session cookie, so it needs an insert policy, but the decision goes
-- through the definer function below so it can record who decided and when atomically.
drop policy if exists "nextvo admins raise approvals" on public.nextvo_zenitsu_approvals;
create policy "nextvo admins raise approvals" on public.nextvo_zenitsu_approvals
  for insert to authenticated with check (public.nextvo_is_admin());

-- Usage rows are written by the server on behalf of a signed-in admin. The service role
-- bypasses RLS; this policy exists for completeness if a route uses the session client.
drop policy if exists "nextvo admins record ai usage" on public.nextvo_ai_usage;
create policy "nextvo admins record ai usage" on public.nextvo_ai_usage
  for insert to authenticated with check (public.nextvo_is_admin());

-- -------------------------------------------------------------------------------------
-- Grants
--
-- Column-scoped writes only. In particular there is no UPDATE grant on
-- nextvo_zenitsu_approvals: a pending request must not be editable after the fact.
-- -------------------------------------------------------------------------------------
revoke all on public.nextvo_zenitsu_conversations from anon;
revoke all on public.nextvo_zenitsu_messages from anon;
revoke all on public.nextvo_zenitsu_approvals from anon;
revoke all on public.nextvo_ai_usage from anon;

grant select, insert on public.nextvo_zenitsu_conversations to authenticated;
grant update (title, updated_at) on public.nextvo_zenitsu_conversations to authenticated;
grant select, insert on public.nextvo_zenitsu_messages to authenticated;
grant select, insert on public.nextvo_zenitsu_approvals to authenticated;
grant select, insert on public.nextvo_ai_usage to authenticated;

-- -------------------------------------------------------------------------------------
-- Deciding an approval
--
-- A definer function so the decision, its author and its timestamp land in one atomic
-- step. Without this, "approved" and "approved_by" could disagree after a failed second
-- update.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_zenitsu_decide_approval(
  p_id uuid,
  p_approve boolean,
  p_note text default null
)
returns public.nextvo_zenitsu_approvals
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.nextvo_zenitsu_approvals;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.nextvo_zenitsu_approvals
  set status = case when p_approve then 'approved' else 'rejected' end,
      decided_at = now(),
      decided_by = auth.uid(),
      decision_note = nullif(trim(coalesce(p_note, '')), '')
  where id = p_id
    and status = 'pending'
  returning * into v_row;

  if v_row.id is null then
    raise exception 'That approval request is not pending. It may already have been decided.';
  end if;

  return v_row;
end;
$$;

revoke all on function public.nextvo_zenitsu_decide_approval(uuid, boolean, text) from public, anon;
grant execute on function public.nextvo_zenitsu_decide_approval(uuid, boolean, text) to authenticated;

-- -------------------------------------------------------------------------------------
-- Daily usage counts for the budget check
--
-- Counting rows on every request would be fine at this volume, but doing it in one
-- place means the definition of "today" (Africa/Lagos) lives in SQL rather than being
-- reimplemented per caller.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_ai_usage_today(p_task text)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select count(*)::integer
  from public.nextvo_ai_usage
  where task = p_task
    and ok = true
    and created_at >= date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos';
$$;

revoke all on function public.nextvo_ai_usage_today(text) from public, anon;
grant execute on function public.nextvo_ai_usage_today(text) to authenticated;

commit;

-- =====================================================================================
-- Verification, to run afterwards:
--
--   select relname, relrowsecurity from pg_class
--   where relname like 'nextvo_zenitsu%' or relname = 'nextvo_ai_usage';
--   -- every row must show relrowsecurity = true
--
--   select has_table_privilege('anon', 'public.nextvo_zenitsu_approvals', 'select');
--   -- must be false
-- =====================================================================================
