-- =====================================================================================
-- PRE-ORDER NOTIFICATIONS AND SCHEDULING (Part 4.)
--
-- The fulfilment work of Part 3 produces events a customer and the owner actually need
-- to hear about: payment confirmed, tracking recorded, five days on the water, arrival
-- in Nigeria. This migration gives those messages the same governed delivery path the
-- briefings and the low-stock digest already use — a rule row per kind (the gate raises
-- without one), the gate and record functions taught to remember WHICH order a message
-- belongs to, and a configured window for "has this been waiting to be ordered too
-- long?".
--
-- Nothing here sends anything. Sending happens in the crons and the admin route, behind
-- nextvo_notification_gate, with WhatsApp only when WHATSAPP_TOKEN and
-- WHATSAPP_PHONE_NUMBER_ID are actually configured.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. Rules for the new kinds.
--
--     The gate raises 'No notification rule is configured for %' for an unknown kind —
--     deliberately, so a new sender cannot quietly bypass quiet hours and caps by
--     inventing a kind. Quiet hours are Lagos time, same as every other rule here:
--     customers are not woken at 23:00 by a tracking update, and neither is the owner.
-- -------------------------------------------------------------------------------------
--     Quiet hours and the minimum gap are per kind on purpose. The three TRANSACTIONAL
--     kinds (payment, tracking, arrival) answer something the customer is waiting for
--     right now — often minutes after they paid — so their quiet window and rate gap are
--     zero: a held one-shot message is a message nobody ever sends, because nothing
--     retries it. Their daily cap still applies. The five-day transit update and the
--     owner's digests are scheduled traffic, so they keep real quiet hours, real gaps
--     and the brief's rule that a scheduled message waits rather than wakes anyone.
insert into public.nextvo_notification_rules
  (kind, label, quiet_from_hour, quiet_to_hour, min_minutes_between, max_per_day)
values
  ('preorder_payment_confirmed', 'Pre-order payment confirmed', 0, 0,  0,  40),
  ('preorder_tracking_update',   'Pre-order tracking available', 0, 0,  0,  40),
  ('preorder_transit_update',    'Pre-order transit update (every 5 days)', 21, 7, 30, 20),
  ('preorder_arrived_update',    'Pre-order arrived in Nigeria', 0, 0,  0,  40),
  ('preorder_admin_alert',       'Pre-order admin alert (immediate)',    22, 6, 0, 30),
  ('preorder_admin_digest',      'Pre-order admin digest (daily)',       22, 6, 60, 4)
on conflict (kind) do nothing;

-- -------------------------------------------------------------------------------------
-- 2. "Has this waited too long to be ordered?" — a configurable window in days.
--
--     Stored inside the existing `preorder` settings key rather than a new key, so the
--     threshold and this window are read, written and audited as one object. Default 3
--     days: long enough for a supplier quote to arrive, short enough that a stuck
--     pre-order is noticed. Readers fall back to the default when the key is absent,
--     exactly as they do for the threshold.
-- -------------------------------------------------------------------------------------
update public.nextvo_store_settings
   set value = value || jsonb_build_object('not_ordered_days', 3),
       updated_at = now()
 where key = 'preorder'
   and jsonb_typeof(value) = 'object'
   and not (value ? 'not_ordered_days');

-- -------------------------------------------------------------------------------------
-- 3. The gate learns the order.
--
--     Suppression rows (dedup, quiet hours, caps) used to carry only the kind, so a
--     held message was invisible on the order it belongs to. p_order_id is a trailing
--     defaulted parameter: every existing caller keeps working unchanged, and the
--     dropped-and-recreated body differs from the Zenitsu-brief original only by the
--     extra column on that one insert.
-- -------------------------------------------------------------------------------------
drop function if exists public.nextvo_notification_gate(text, text, timestamptz);

create or replace function public.nextvo_notification_gate(
  p_kind text,
  p_dedup_key text,
  p_now timestamptz default now(),
  p_order_id uuid default null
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
    insert into public.nextvo_notification_log
      (schedule_kind, dedup_key, template, recipient_masked, status, detail, lagos_day, created_at, order_id, channel)
    values (
      p_kind, p_dedup_key, p_kind, 'scheduled', v_reason,
      case v_reason
        when 'skipped_quiet' then format('quiet hours %s:00-%s:00 Lagos', v_rule.quiet_from_hour, v_rule.quiet_to_hour)
        when 'skipped_day_cap' then format('%s already sent today, cap is %s', v_sent_today, v_rule.max_per_day)
        when 'skipped_dedup' then 'the same content was already sent'
        when 'skipped_rate' then format('last send was under %s minutes ago', v_rule.min_minutes_between)
        else null
      end,
      v_lagos_day, v_now, p_order_id, 'whatsapp'
    );
  end if;

  return query select (v_reason is null), v_reason, v_rule.max_per_day, v_sent_today;
end;
$gate$;

revoke all on function public.nextvo_notification_gate(text, text, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.nextvo_notification_gate(text, text, timestamptz, uuid) to service_role;

-- -------------------------------------------------------------------------------------
-- 4. The record learns the order and the channel.
--
--     Same contract as the gate: a trailing defaulted parameter, so the cron's existing
--     named-argument calls resolve unchanged. The order id is what makes a customer
--     message appear in that order's communication history; the channel is what the
--     history shows instead of a blank.
-- -------------------------------------------------------------------------------------
drop function if exists public.nextvo_notification_record(text, text, text, text, timestamptz);

create or replace function public.nextvo_notification_record(
  p_kind text,
  p_dedup_key text,
  p_status text,
  p_detail text default null,
  p_now timestamptz default now(),
  p_order_id uuid default null,
  p_channel text default 'whatsapp'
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

  insert into public.nextvo_notification_log
    (schedule_kind, dedup_key, template, recipient_masked, status, detail, lagos_day, created_at, order_id, channel)
  values (
    p_kind, p_dedup_key, p_kind, 'scheduled', p_status,
    nullif(trim(coalesce(p_detail, '')), ''), v_lagos_day, coalesce(p_now, now()),
    p_order_id, coalesce(nullif(trim(coalesce(p_channel, '')), ''), 'whatsapp')
  )
  returning id into v_id;

  return v_id;
end;
$record$;

revoke all on function public.nextvo_notification_record(text, text, text, text, timestamptz, uuid, text) from public, anon, authenticated;
grant execute on function public.nextvo_notification_record(text, text, text, text, timestamptz, uuid, text) to service_role;

commit;
