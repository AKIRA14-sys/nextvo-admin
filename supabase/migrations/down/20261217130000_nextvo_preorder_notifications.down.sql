-- =====================================================================================
-- DOWN for 20261217130000_nextvo_preorder_notifications.sql (Part 4.)
--
-- Restores the notification gate and record to the exact functions the Zenitsu brief
-- shipped (bodies copied verbatim from 20261207210000_nextvo_zenitsu_notifications.sql,
-- which is where they still live), removes the six pre-order rules, and takes the
-- not-ordered window back out of the settings key.
--
-- Each function is recreated BEFORE its grants are touched: REVOKE and GRANT name the
-- signature exactly and fail when it does not exist, so the order below is load-bearing.
--
-- Not reversible by this file: the notification_log rows Part 4 recorded (history is
-- never deleted) and a not_ordered_days value an owner has since changed.
-- =====================================================================================

begin;

-- Drop the Part 4 signatures first: the recreates below install the originals.
drop function if exists public.nextvo_notification_gate(text, text, timestamptz, uuid);
drop function if exists public.nextvo_notification_record(text, text, text, text, timestamptz, uuid, text);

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

-- Original gate grants, as the Zenitsu migration issued them.
revoke all on function public.nextvo_notification_gate(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.nextvo_notification_gate(text, text, timestamptz) to service_role;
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

-- Original record grants, as the Zenitsu migration issued them.
revoke all on function public.nextvo_notification_record(text, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.nextvo_notification_record(text, text, text, text, timestamptz) to service_role;

-- The six rules this migration seeded: gone with it, so the gate's "no rule is
-- configured for %" refusal becomes the normal state for these kinds again.
delete from public.nextvo_notification_rules
 where kind in (
   'preorder_payment_confirmed',
   'preorder_tracking_update',
   'preorder_transit_update',
   'preorder_arrived_update',
   'preorder_admin_alert',
   'preorder_admin_digest'
 );

-- The window leaves the settings key; the threshold written in Part 2 stays.
update public.nextvo_store_settings
   set value = value - 'not_ordered_days',
       updated_at = now()
 where key = 'preorder'
   and jsonb_typeof(value) = 'object'
   and value ? 'not_ordered_days';

commit;
