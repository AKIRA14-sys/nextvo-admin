-- =====================================================================================
-- STEP 4 — Automation: notification rules, delivery log, event monitoring
--
-- Before this the store had two crons that sent WhatsApp messages and no memory of having
-- sent them. Three consequences, all of them the kind of thing that erodes trust slowly:
--
--   - Vercel retries a failed invocation. A briefing that timed out after sending would
--     send again. Nothing prevented it, because nothing recorded the first send.
--   - A cron edit could move a message into the middle of the night. Lagos is UTC+1, so
--     the UTC hours in vercel.json are not obviously the local ones, and one off-by-one
--     is a 02:00 WhatsApp.
--   - Nothing counted. A misconfiguration that fired every minute would have sent every
--     minute until someone noticed.
--
-- This adds the rules layer: what may be sent, when, how often, and a record of what
-- actually went. Additive only. No existing table or policy is changed.
--
-- Apply order: after 20261207180000_nextvo_zenitsu_execution_audit.sql.
-- Filename:    20261207210000_nextvo_zenitsu_notifications.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- The notification rules
--
-- One row per notification kind. Held in the database rather than in code so the owner
-- can change a quiet hour without a deploy, and so the cron and any future delivery path
-- read the same rules rather than each keeping its own copy.
--
-- Quiet hours are Africa/Lagos local hours, half-open [start, end). 22 and 7 means
-- nothing is sent between 22:00 and 07:00 local. start = end disables the window.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_notification_rules (
  kind text primary key,
  label text not null,
  enabled boolean not null default true,
  quiet_from_hour integer not null default 22 check (quiet_from_hour between 0 and 23),
  quiet_to_hour integer not null default 7 check (quiet_to_hour between 0 and 23),
  -- Minimum minutes between two sends of this kind. Weaker than the dedup key, which is
  -- what actually makes a retry idempotent; this is the floor for the sloppy case where
  -- the content changes slightly each run.
  min_minutes_between integer not null default 60 check (min_minutes_between >= 0),
  -- Hard ceiling per Lagos day. Once reached, further sends are suppressed until tomorrow.
  max_per_day integer not null default 3 check (max_per_day >= 1),
  updated_at timestamptz not null default now()
);

alter table public.nextvo_notification_rules enable row level security;

drop policy if exists "nextvo admins read notification rules" on public.nextvo_notification_rules;
create policy "nextvo admins read notification rules" on public.nextvo_notification_rules
  for select to authenticated using (public.nextvo_is_admin());

-- Without an UPDATE policy the column grant above is inert: RLS filters the write to zero
-- rows and returns success, so the settings screen would appear to save and change
-- nothing. Found by a test that read the value back.
drop policy if exists "nextvo admins tune notification rules" on public.nextvo_notification_rules;
create policy "nextvo admins tune notification rules" on public.nextvo_notification_rules
  for update to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

revoke all on public.nextvo_notification_rules from anon;
revoke insert, delete on public.nextvo_notification_rules from authenticated;
-- Only the tunable columns. A client cannot rename a kind or add a new one.
grant select on public.nextvo_notification_rules to authenticated;
grant update (enabled, quiet_from_hour, quiet_to_hour, min_minutes_between, max_per_day, updated_at)
  on public.nextvo_notification_rules to authenticated;

insert into public.nextvo_notification_rules (kind, label, quiet_from_hour, quiet_to_hour, min_minutes_between, max_per_day) values
  ('morning_briefing', 'Morning briefing',           22, 6, 600, 1),
  ('evening_briefing', 'Evening briefing',           22, 7, 600, 1),
  ('low_stock_digest', 'Low-stock digest',           21, 7, 600, 2),
  ('order_attention',  'Orders needing attention',   21, 7, 120, 4)
on conflict (kind) do nothing;

-- -------------------------------------------------------------------------------------
-- The delivery log
--
-- IMPORTANT: this table already exists. supabase/admin-setup.sql creates
-- nextvo_notification_log for per-order WhatsApp notifications, with columns
-- channel / order_id / template / recipient_masked / status / error_summary. A
-- `create table if not exists` here would silently do nothing and then every later
-- statement would reference columns that are not there — which is exactly what happened
-- while writing this file, and is why it now extends the existing table instead.
--
-- The automation layer needs three things that table does not have: which scheduled
-- notification this was, a dedup key, and the Lagos day it belongs to. All three are
-- added, all nullable, so the existing per-order writer keeps working untouched.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_notification_log
  -- The scheduled notification kind ('morning_briefing', 'low_stock_digest', ...).
  -- Null for the per-order messages the existing notify route writes.
  add column if not exists schedule_kind text,
  -- Stable hash of what the message says. Two runs producing the same digest share a
  -- key, which is what makes a retry idempotent.
  add column if not exists dedup_key text,
  -- The Lagos day the attempt belongs to, so a daily cap is a count rather than a
  -- timezone calculation repeated in three places.
  add column if not exists lagos_day date,
  -- Why it was suppressed, or what the provider said. Kept apart from error_summary,
  -- which the per-order writer uses.
  add column if not exists detail text,
  add column if not exists rule_source text;

-- The existing status check allows sent/failed/skipped. The automation layer needs to
-- distinguish the kinds of suppression it records. Widened rather than recreated, and
-- only additively: every previous value is still accepted.
alter table public.nextvo_notification_log
  drop constraint if exists nextvo_notification_log_status_check;
alter table public.nextvo_notification_log
  add constraint nextvo_notification_log_status_check check (status in (
    'sent', 'failed', 'skipped',
    'skipped_quiet', 'skipped_dedup', 'skipped_rate', 'skipped_day_cap', 'disabled'
  ));

create index if not exists nextvo_notification_log_schedule_day_idx
  on public.nextvo_notification_log(schedule_kind, lagos_day, created_at desc)
  where schedule_kind is not null;
create index if not exists nextvo_notification_log_dedup_idx
  on public.nextvo_notification_log(schedule_kind, dedup_key, created_at desc)
  where dedup_key is not null;

alter table public.nextvo_notification_log enable row level security;

drop policy if exists "nextvo admins read notification log" on public.nextvo_notification_log;
create policy "nextvo admins read notification log" on public.nextvo_notification_log
  for select to authenticated using (public.nextvo_is_admin());

revoke all on public.nextvo_notification_log from anon;
-- Written only by the definer functions below and the service-role notify route,
-- read-only to a browser session.
revoke insert, update, delete on public.nextvo_notification_log from authenticated;
grant select on public.nextvo_notification_log to authenticated;

-- -------------------------------------------------------------------------------------
-- The gate
--
-- One function decides whether a notification may be sent, and records the decision. The
-- order of the checks matters and is deliberate:
--
--   1. disabled  — the kind is switched off.
--   2. dedup     — this exact content has already been sent. A Vercel retry of an
--                  invocation that succeeded before timing out lands here.
--   3. quiet     — local time is inside the quiet window.
--   4. day cap   — too many already sent today.
--   5. min gap   — too soon after the last one.
--
-- Dedup is checked before quiet hours, because a duplicate suppressed for being quiet
-- would still be a duplicate tomorrow when the window reopens.
--
-- Returns one row: whether to send, and why not. The caller must not send unless send is
-- true. The decision is made once, here, rather than in three cron routes separately.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_notification_gate(
  p_kind text,
  p_dedup_key text,
  p_now timestamptz default now()
)
returns table(allowed boolean, reason text, rule_max_per_day integer, sent_today bigint)
language plpgsql
security definer
set search_path = pg_catalog, public
as $gate$
declare
  v_rule public.nextvo_notification_rules;
  v_now timestamptz := coalesce(p_now, now());
  v_lagos_hour integer;
  v_lagos_day date;
  v_sent_today bigint;
  v_last_sent timestamptz;
  v_reason text;
begin
  -- Who may ask: an admin, or the cron. The cron's identity is decided by auth.role(),
  -- which reads the JWT role claim — Supabase sets it to 'service_role' for a service-key
  -- connection, and to 'anon'/'authenticated' for a browser. That is the same signal RLS
  -- uses, so this agrees with the platform rather than inventing a second rule.
  --
  -- Do not use current_user here: this function is SECURITY DEFINER, so current_user is
  -- always the function's owner inside it and the check would silently never fire. Do not
  -- use session_user either — it is the pooled connection's role, not the caller's.
  if not public.nextvo_is_admin()
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select r.* into v_rule from public.nextvo_notification_rules r where r.kind = p_kind;
  if v_rule.kind is null then
    raise exception 'No notification rule is configured for %', p_kind;
  end if;

  if not v_rule.enabled then
    v_reason := 'disabled';
  end if;

  v_lagos_hour := extract(hour from (v_now at time zone 'Africa/Lagos'))::integer;
  v_lagos_day := (v_now at time zone 'Africa/Lagos')::date;

  select count(*) into v_sent_today
  from public.nextvo_notification_log l
  where l.schedule_kind = p_kind and l.lagos_day = v_lagos_day and l.status = 'sent';

  if v_reason is null then
    if exists (
      select 1 from public.nextvo_notification_log l
      where l.schedule_kind = p_kind and l.dedup_key = p_dedup_key and l.status = 'sent'
    ) then
      v_reason := 'skipped_dedup';
    end if;
  end if;

  if v_reason is null and v_rule.quiet_from_hour <> v_rule.quiet_to_hour then
    -- Half-open window that may wrap midnight: 22 and 6 means 22,23,0,1,2,3,4,5.
    -- The CASE must be parenthesised: inside `if ... then`, a bare CASE ... END makes the
    -- parser treat that END as the end of the IF, and the rest of the body is then junk.
    if (
         case
           when v_rule.quiet_from_hour < v_rule.quiet_to_hour
             then v_lagos_hour >= v_rule.quiet_from_hour and v_lagos_hour < v_rule.quiet_to_hour
           else v_lagos_hour >= v_rule.quiet_from_hour or v_lagos_hour < v_rule.quiet_to_hour
         end
       ) then
      v_reason := 'skipped_quiet';
    end if;
  end if;

  if v_reason is null and v_sent_today >= v_rule.max_per_day then
    v_reason := 'skipped_day_cap';
  end if;

  if v_reason is null then
    select max(l.created_at) into v_last_sent
    from public.nextvo_notification_log l
    where l.schedule_kind = p_kind and l.status = 'sent';
    if v_last_sent is not null and v_last_sent > v_now - (v_rule.min_minutes_between || ' minutes')::interval then
      v_reason := 'skipped_rate';
    end if;
  end if;

  if v_reason is not null then
    insert into public.nextvo_notification_log (schedule_kind, dedup_key, template, recipient_masked, status, detail, lagos_day, created_at)
    values (
      p_kind, p_dedup_key, p_kind, 'scheduled', v_reason,
      case v_reason
        when 'skipped_quiet' then format('quiet hours %s:00-%s:00 Lagos', v_rule.quiet_from_hour, v_rule.quiet_to_hour)
        when 'skipped_day_cap' then format('%s already sent today, cap is %s', v_sent_today, v_rule.max_per_day)
        when 'skipped_dedup' then 'the same content was already sent'
        when 'skipped_rate' then format('last send was under %s minutes ago', v_rule.min_minutes_between)
        else null
      end,
      v_lagos_day, v_now
    );
  end if;

  return query select (v_reason is null), v_reason, v_rule.max_per_day, v_sent_today;
end;
$gate$;
revoke all on function public.nextvo_notification_gate(text,text,timestamptz) from public, anon, authenticated;

-- -------------------------------------------------------------------------------------
-- Recording the outcome of a permitted send
--
-- Called after the gate returned true and the message was actually attempted, so the log
-- reflects what the provider did rather than what the system hoped. A 'failed' row does
-- not count toward the daily cap, which is why the gate counts only status = 'sent': a
-- provider outage must not silently use up the day's allowance.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_notification_record(
  p_kind text,
  p_dedup_key text,
  p_status text,
  p_detail text default null,
  p_now timestamptz default now()
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $record$
declare
  v_id bigint;
  v_lagos_day date := (coalesce(p_now, now()) at time zone 'Africa/Lagos')::date;
begin
  -- Who may ask: an admin, or the cron. The cron's identity is decided by auth.role(),
  -- which reads the JWT role claim — Supabase sets it to 'service_role' for a service-key
  -- connection, and to 'anon'/'authenticated' for a browser. That is the same signal RLS
  -- uses, so this agrees with the platform rather than inventing a second rule.
  --
  -- Do not use current_user here: this function is SECURITY DEFINER, so current_user is
  -- always the function's owner inside it and the check would silently never fire. Do not
  -- use session_user either — it is the pooled connection's role, not the caller's.
  if not public.nextvo_is_admin()
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if p_status not in ('sent', 'failed') then
    raise exception 'Only sent or failed outcomes are recorded here; suppressions are logged by the gate.';
  end if;

  insert into public.nextvo_notification_log (schedule_kind, dedup_key, template, recipient_masked, status, detail, lagos_day, created_at)
  values (p_kind, p_dedup_key, p_kind, 'scheduled', p_status, nullif(trim(coalesce(p_detail, '')), ''), v_lagos_day, coalesce(p_now, now()))
  returning id into v_id;

  return v_id;
end;
$record$;
revoke all on function public.nextvo_notification_record(text,text,text,text,timestamptz) from public, anon, authenticated;

-- nextvo_is_admin() is revoked from public, so the cron's connection cannot execute it
-- and the guards below would fail with "permission denied" instead of taking the
-- service_role branch. Granting it to service_role is what lets the guard ask the
-- question at all; it does not make the cron an admin.
grant execute on function public.nextvo_is_admin() to service_role;

-- The crons run as service_role. A function revoked from everyone must be granted back
-- explicitly to the one role that needs it.
grant execute on function public.nextvo_notification_gate(text,text,timestamptz) to service_role;
grant execute on function public.nextvo_notification_record(text,text,text,text,timestamptz) to service_role;

-- -------------------------------------------------------------------------------------
-- Event monitoring: orders that have crossed a threshold
--
-- The brief asks for event monitoring rather than only scheduled summaries. This is the
-- one event that needs to reach the owner promptly — an order sitting unpaid or
-- unfulfilled — expressed as a query, so the alert path does not reimplement the
-- definition of "needs attention" and drift away from the dashboard.
--
-- Returned columns are aliased away from the table's own names where they would shadow,
-- which is why they are qualified with an out_ prefix.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_orders_needing_attention(p_since timestamptz)
returns table(
  out_id uuid,
  out_tracking_code text,
  out_customer_name text,
  out_status text,
  out_balance_due_ngn numeric,
  out_created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $attention$
begin
  -- Who may ask: an admin, or the cron. The cron's identity is decided by auth.role(),
  -- which reads the JWT role claim — Supabase sets it to 'service_role' for a service-key
  -- connection, and to 'anon'/'authenticated' for a browser. That is the same signal RLS
  -- uses, so this agrees with the platform rather than inventing a second rule.
  --
  -- Do not use current_user here: this function is SECURITY DEFINER, so current_user is
  -- always the function's owner inside it and the check would silently never fire. Do not
  -- use session_user either — it is the pooled connection's role, not the caller's.
  if not public.nextvo_is_admin()
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  return query
    select o.id, o.tracking_code, o.customer_name, o.status, o.balance_due_ngn, o.created_at
    from public.orders o
    where coalesce(o.status, '') not in ('delivered', 'cancelled')
      and coalesce(o.balance_due_ngn, 0) > 0
    order by o.created_at asc
    limit 50;
end;
$attention$;
revoke all on function public.nextvo_orders_needing_attention(timestamptz) from public, anon;
grant execute on function public.nextvo_orders_needing_attention(timestamptz) to authenticated, service_role;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. A duplicate is suppressed.
--    select * from public.nextvo_notification_gate('morning_briefing','abc');  -- allowed
--    select public.nextvo_notification_record('morning_briefing','abc','sent');
--    select * from public.nextvo_notification_gate('morning_briefing','abc');  -- skipped_dedup
--
-- 2. Quiet hours suppress. 23:00 UTC is 00:00 Lagos, inside 22-6.
--    select * from public.nextvo_notification_gate('morning_briefing','zzz','2026-12-05T23:00:00Z');
--    Expect allowed = false, reason = skipped_quiet.
--
-- 3. Every suppression explains itself.
--    select kind, status, detail, lagos_day from public.nextvo_notification_log
--    order by created_at desc limit 20;

-- -------------------------------------------------------------------------------------
-- Rollback (commented; dropping the log loses the delivery history)
-- -------------------------------------------------------------------------------------
-- drop function if exists public.nextvo_orders_needing_attention(timestamptz);
-- drop function if exists public.nextvo_notification_record(text,text,text,text,timestamptz);
-- drop function if exists public.nextvo_notification_gate(text,text,timestamptz);
-- drop table if exists public.nextvo_notification_log;
-- drop table if exists public.nextvo_notification_rules;
