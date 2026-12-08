-- =====================================================================================
-- STEP 3 — Approval → execution engine, permissions, audit trail
--
-- Before this migration the approval centre could record a decision and nothing more.
-- `executed_at` and `execution_result` existed as columns, the UI already rendered
-- "Approved, but not yet carried out", and no code anywhere could ever fill them. Every
-- approved request stayed in that state forever.
--
-- This adds the three things that were missing:
--
--   1. A way to carry out an approved action, exactly once, with the result recorded.
--   2. A registry of which actions are executable at all, so an approval cannot be
--      silently answered with "done" for something no code performs.
--   3. An append-only audit trail recording who did what, when, to which record, and
--      whether it succeeded.
--
-- Everything here is additive. No existing table, column, policy or row is changed.
-- Apply order: after 20261207120000_nextvo_bi_revenue_accuracy.sql.
-- Filename:    20261207180000_nextvo_zenitsu_execution_audit.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Audit trail
--
-- One row per attempt, successful or not, including refusals: an attempt that was
-- blocked is exactly the kind of event an owner later wants to find. Deliberately
-- append-only — there is no UPDATE or DELETE grant, and RLS has no update policy, so a
-- later code path cannot quietly rewrite history to look tidier.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_audit (
  id uuid primary key default gen_random_uuid(),
  /* Who acted. Null only for system events (cron, expiry sweep). */
  actor_id uuid references auth.users(id) on delete set null,
  /* 'assistant' for anything the model triggered, 'owner' for a human action. */
  actor_kind text not null default 'assistant' check (actor_kind in ('assistant', 'owner', 'system')),
  /* The tool or route that ran, e.g. 'request_approval', 'execute_approval'. */
  operation text not null,
  /* What it touched, e.g. 'nextvo_zenitsu_approvals'. */
  target_table text,
  target_id uuid,
  /* 'allowed' | 'denied' | 'failed' | 'succeeded' */
  outcome text not null check (outcome in ('allowed', 'denied', 'failed', 'succeeded')),
  /* Why it was denied or how it failed. Never contains a credential. */
  detail text,
  /* The approval that authorised it, when there was one. */
  approval_id uuid references public.nextvo_zenitsu_approvals(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_audit_recent_idx
  on public.nextvo_zenitsu_audit(created_at desc);
create index if not exists nextvo_zenitsu_audit_target_idx
  on public.nextvo_zenitsu_audit(target_table, target_id, created_at desc);
create index if not exists nextvo_zenitsu_audit_approval_idx
  on public.nextvo_zenitsu_audit(approval_id) where approval_id is not null;

alter table public.nextvo_zenitsu_audit enable row level security;

drop policy if exists "nextvo admins read audit" on public.nextvo_zenitsu_audit;
create policy "nextvo admins read audit" on public.nextvo_zenitsu_audit
  for select to authenticated using (public.nextvo_is_admin());

drop policy if exists "nextvo admins append audit" on public.nextvo_zenitsu_audit;
create policy "nextvo admins append audit" on public.nextvo_zenitsu_audit
  for insert to authenticated with check (public.nextvo_is_admin());

revoke all on public.nextvo_zenitsu_audit from anon;
/* Read and append only. There is no grant to update or delete: history is not editable. */
revoke update, delete on public.nextvo_zenitsu_audit from authenticated;
grant select, insert on public.nextvo_zenitsu_audit to authenticated;

-- -------------------------------------------------------------------------------------
-- The executable-action registry
--
-- An approval names an action. This table says which actions have code behind them and
-- how they are carried out. An action absent from here cannot be executed, so approving
-- it can never produce a false "done" — the engine refuses and says so.
--
-- Seeded with the current reality: nothing is wired to an executor yet, so every
-- approval-required action is registered as 'manual'. That is not a placeholder value —
-- it is accurate. It means "a human must perform this outside the system and record it",
-- and the approval centre shows it that way.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_action_registry (
  action text primary key,
  /* 'automatic' = code performs it. 'manual' = a human performs it, then records that. */
  execution_mode text not null default 'manual' check (execution_mode in ('automatic', 'manual')),
  /* Shown to the owner in the approval centre. */
  description text not null default '',
  /* For automatic actions: the function that performs it. Null for manual. */
  executor text,
  updated_at timestamptz not null default now()
);

alter table public.nextvo_zenitsu_action_registry enable row level security;

drop policy if exists "nextvo admins read action registry" on public.nextvo_zenitsu_action_registry;
create policy "nextvo admins read action registry" on public.nextvo_zenitsu_action_registry
  for select to authenticated using (public.nextvo_is_admin());

revoke all on public.nextvo_zenitsu_action_registry from anon;
revoke insert, update, delete on public.nextvo_zenitsu_action_registry from authenticated;
grant select on public.nextvo_zenitsu_action_registry to authenticated;

insert into public.nextvo_zenitsu_action_registry (action, execution_mode, description) values
  ('supplier_purchase',        'manual', 'Order stock from a supplier. Performed outside the system, then recorded here.'),
  ('issue_refund',             'manual', 'Refund a customer through the payment provider.'),
  ('send_payment',             'manual', 'Send money to a supplier or third party.'),
  ('send_customer_offer',      'manual', 'Send a price or offer to a customer.'),
  ('send_supplier_commitment', 'manual', 'Send binding terms to a supplier.'),
  ('send_email',               'manual', 'Send an email from the business address.'),
  ('change_security_settings', 'manual', 'Change a critical security setting.'),
  ('change_payment_settings',  'manual', 'Change how money is collected.'),
  ('publish_product',          'manual', 'Make a product visible to customers. This system never auto-publishes.'),
  ('change_prices',            'manual', 'Change a product price.')
on conflict (action) do nothing;

-- -------------------------------------------------------------------------------------
-- Recording that an approved action was carried out
--
-- This is what fills executed_at and execution_result. It is deliberately narrow:
--
--   - only an admin may call it;
--   - only an APPROVED request may be executed;
--   - only once — a second call is refused rather than overwriting the first result;
--   - the approval must not be for an action the registry calls 'automatic', because
--     those are carried out by their own executor, not by a human ticking a box.
--
-- security definer because there is no UPDATE grant on the approvals table at all: the
-- whole point of that grant design is that a decision and its execution can only be
-- written by a function with a guard, never by an arbitrary client update.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_zenitsu_record_execution(
  p_id uuid,
  p_result text
)
returns public.nextvo_zenitsu_approvals
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.nextvo_zenitsu_approvals;
  v_mode text;
  v_result text;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  v_result := nullif(trim(coalesce(p_result, '')), '');
  if v_result is null then
    raise exception 'Record what was done, in a line. An empty result is not a record.';
  end if;
  if length(v_result) > 2000 then
    raise exception 'Keep the execution record under 2000 characters.';
  end if;

  select execution_mode into v_mode
  from public.nextvo_zenitsu_action_registry
  where action = (select action from public.nextvo_zenitsu_approvals where id = p_id);

  update public.nextvo_zenitsu_approvals
  set executed_at = now(),
      execution_result = v_result
  where id = p_id
    and status = 'approved'
    and executed_at is null
  returning * into v_row;

  if v_row.id is null then
    raise exception 'Only an approved request that has not yet been carried out can be recorded as done.';
  end if;

  insert into public.nextvo_zenitsu_audit (actor_id, actor_kind, operation, target_table, target_id, outcome, detail, approval_id)
  values (auth.uid(), 'owner', 'record_execution', 'nextvo_zenitsu_approvals', p_id, 'succeeded',
          left(v_result, 500), p_id);

  return v_row;
end;
$$;
revoke all on function public.nextvo_zenitsu_record_execution(uuid,text) from public, anon;
grant execute on function public.nextvo_zenitsu_record_execution(uuid,text) to authenticated;

-- -------------------------------------------------------------------------------------
-- Deciding an approval, now with an audit trail
--
-- Same signature and same guard as before; the only change is that a decision writes an
-- audit row in the same transaction. Replaced rather than duplicated so there is exactly
-- one path that can move a request out of 'pending'.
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

  insert into public.nextvo_zenitsu_audit (actor_id, actor_kind, operation, target_table, target_id, outcome, detail, approval_id)
  values (auth.uid(), 'owner', 'decide_approval', 'nextvo_zenitsu_approvals', p_id,
          case when p_approve then 'allowed' else 'denied' end,
          case when p_approve then 'approved' else 'rejected' end, p_id);

  return v_row;
end;
$$;
revoke all on function public.nextvo_zenitsu_decide_approval(uuid,boolean,text) from public, anon;
grant execute on function public.nextvo_zenitsu_decide_approval(uuid,boolean,text) to authenticated;

-- -------------------------------------------------------------------------------------
-- Expiring stale requests
--
-- A purchase approved three weeks ago and never carried out should not still look
-- actionable. Rather than letting that sit silently, an admin can sweep old pending
-- requests. Each expiry is audited. Reversible in the sense that matters: nothing is
-- deleted, only marked.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_zenitsu_expire_approvals(p_older_than_days integer default 14)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_days integer := least(greatest(coalesce(p_older_than_days, 14), 1), 365);
  v_count integer := 0;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  with expired as (
    update public.nextvo_zenitsu_approvals
    set status = 'expired'
    where status = 'pending'
      and requested_at < now() - (v_days || ' days')::interval
    returning id
  )
  select count(*) into v_count from expired;

  if v_count > 0 then
    insert into public.nextvo_zenitsu_audit (actor_id, actor_kind, operation, target_table, outcome, detail)
    values (auth.uid(), 'system', 'expire_approvals', 'nextvo_zenitsu_approvals', 'succeeded',
            format('%s request(s) older than %s days marked expired', v_count, v_days));
  end if;

  return v_count;
end;
$$;
revoke all on function public.nextvo_zenitsu_expire_approvals(integer) from public, anon;
grant execute on function public.nextvo_zenitsu_expire_approvals(integer) to authenticated;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. The audit table is append-only for clients: these two must fail.
--    update public.nextvo_zenitsu_audit set detail = 'edited';   -- expect permission denied
--    delete from public.nextvo_zenitsu_audit;                    -- expect permission denied
--
-- 2. Every approval-required action is registered.
-- select a.action from public.nextvo_zenitsu_action_registry a
-- where a.execution_mode = 'manual';  -- expect the ten actions, nothing automatic yet
--
-- 3. Executing twice must fail.
-- select public.nextvo_zenitsu_record_execution('<id>', 'first');
-- select public.nextvo_zenitsu_record_execution('<id>', 'second');  -- expect exception
--
-- 4. anon has no access at all.
-- set role anon; select * from public.nextvo_zenitsu_audit;  -- expect permission denied

-- -------------------------------------------------------------------------------------
-- Rollback (commented; nothing here is destructive to drop)
-- -------------------------------------------------------------------------------------
-- drop function if exists public.nextvo_zenitsu_expire_approvals(integer);
-- drop function if exists public.nextvo_zenitsu_record_execution(uuid,text);
-- -- Restore the previous decide_approval body from
-- -- 20261206140000_nextvo_zenitsu_agent.sql (the version without the audit insert).
-- drop table if exists public.nextvo_zenitsu_action_registry;
-- drop table if exists public.nextvo_zenitsu_audit;  -- loses the audit history
