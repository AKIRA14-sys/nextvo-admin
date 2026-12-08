-- =====================================================================================
-- STEP 2 — Business intelligence: revenue and date accuracy
--
-- Additive and corrective only. No table is dropped, no row is deleted, no column is
-- removed, and no policy is loosened.
--
-- Two defects are fixed, both of which made a report quietly wrong rather than visibly
-- broken:
--
-- 1. nextvo_admin_verified_revenue_by_day bucketed payments by UTC calendar date. The
--    store reports in Africa/Lagos, which is UTC+1, so every payment between 23:00 and
--    23:59 UTC was counted on the previous day. A day's chart could disagree with the
--    same day's total by whatever landed in that hour. The bucket is now a Lagos date.
--
-- 2. There was no way to ask "how much of the period's order value is settled and how
--    much is still owed", so the answer depended on the model inferring it. Cash-on-
--    delivery and part-paid orders make that inference unsafe. nextvo_admin_revenue_split
--    answers it from the ledger and the balance fields, and separately counts orders
--    awaiting cash on delivery, which are never revenue until a human confirms them.
--
-- Apply order: after 20261207090000_nextvo_zenitsu_history_memory.sql.
-- Filename:    20261207120000_nextvo_bi_revenue_accuracy.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Fix 1: daily verified revenue in the store's own calendar
--
-- `at time zone 'Africa/Lagos'` converts the instant to Lagos wall-clock time and casts
-- to date, so 23:30 UTC on the 4th becomes 00:30 on the 5th and counts on the 5th —
-- which is when the owner saw the money arrive.
--
-- create or replace keeps the existing signature, so no caller changes and no grants
-- are lost. They are re-issued anyway so the file is safe to re-run.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_admin_verified_revenue_by_day(p_start timestamptz,p_end timestamptz)
returns table(revenue_date date,revenue_ngn numeric)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return query
    select (p.verified_at at time zone 'Africa/Lagos')::date, sum(p.amount)::numeric
    from public.nextvo_verified_payments p
    where p.status = 'verified'
      and p.currency_code = 'NGN'
      and p.verified_at >= p_start
      and p.verified_at < p_end
    group by (p.verified_at at time zone 'Africa/Lagos')::date
    order by 1;
end;
$$;
revoke all on function public.nextvo_admin_verified_revenue_by_day(timestamptz,timestamptz) from public, anon;
grant execute on function public.nextvo_admin_verified_revenue_by_day(timestamptz,timestamptz) to authenticated;

comment on function public.nextvo_admin_verified_revenue_by_day(timestamptz,timestamptz) is
  'Verified NGN revenue per Lagos calendar day. Lagos is UTC+1 with no DST, so this is not the same as a UTC date bucket.';

-- -------------------------------------------------------------------------------------
-- New: the settlement split, in one place
--
-- Every figure comes from a different source on purpose:
--
--   verified_ngn        nextvo_verified_payments where status='verified' — the only
--                       table a provider webhook writes. This is revenue.
--   pending_ngn         ledger rows that exist but have not settled. Not revenue.
--   failed_ngn          ledger rows the provider rejected. Not revenue.
--   refunded_ngn        settled and then reversed. Reported apart from revenue so a
--                       refund does not silently reduce the day's takings.
--   order_value_ngn     sum of orders.total_amount_ngn placed in the period. What was
--                       ordered, which is not what was paid.
--   outstanding_ngn     sum of orders.balance_due_ngn placed in the period. Still owed.
--   cod_orders_awaiting count of orders whose provider recorded cash on delivery and
--                       which are not yet settled. These are never revenue on arrival.
--
-- "Awaiting cash on delivery" is detected from the ledger's payment_method text because
-- there is no dedicated column yet; adding one would be an additive change worth doing
-- but is not needed to stop these being counted as revenue.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_admin_revenue_split(p_start timestamptz, p_end timestamptz)
returns table(
  verified_ngn numeric,
  verified_payment_count bigint,
  pending_ngn numeric,
  failed_ngn numeric,
  refunded_ngn numeric,
  order_value_ngn numeric,
  order_count bigint,
  outstanding_ngn numeric,
  cod_orders_awaiting bigint
)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;

  return query
    with ledger as (
      select
        coalesce(sum(p.amount) filter (where p.status = 'verified' and p.currency_code = 'NGN'), 0)::numeric as verified_ngn,
        count(*)          filter (where p.status = 'verified' and p.currency_code = 'NGN')::bigint       as verified_payment_count,
        coalesce(sum(p.amount) filter (where p.status = 'pending'  and p.currency_code = 'NGN'), 0)::numeric as pending_ngn,
        coalesce(sum(p.amount) filter (where p.status = 'failed'   and p.currency_code = 'NGN'), 0)::numeric as failed_ngn,
        coalesce(sum(p.amount) filter (where p.status = 'refunded' and p.currency_code = 'NGN'), 0)::numeric as refunded_ngn
      from public.nextvo_verified_payments p
      where p.created_at >= p_start and p.created_at < p_end
    ),
    placed as (
      select
        coalesce(sum(o.total_amount_ngn), 0)::numeric as order_value_ngn,
        count(*)::bigint                              as order_count,
        coalesce(sum(o.balance_due_ngn), 0)::numeric  as outstanding_ngn
      from public.orders o
      where o.created_at >= p_start and o.created_at < p_end
        and coalesce(o.status, '') <> 'cancelled'
    ),
    cod as (
      select count(*)::bigint as cod_orders_awaiting
      from public.orders o
      where o.created_at >= p_start and o.created_at < p_end
        and coalesce(o.status, '') <> 'cancelled'
        and coalesce(o.balance_due_ngn, 0) > 0
        and exists (
          select 1 from public.nextvo_verified_payments p
          where p.order_id = o.id
            and p.status <> 'verified'
            and p.payment_method ilike '%cash on delivery%'
        )
    )
    select ledger.verified_ngn, ledger.verified_payment_count, ledger.pending_ngn,
           ledger.failed_ngn, ledger.refunded_ngn, placed.order_value_ngn,
           placed.order_count, placed.outstanding_ngn, cod.cod_orders_awaiting
    from ledger, placed, cod;
end;
$$;
revoke all on function public.nextvo_admin_revenue_split(timestamptz,timestamptz) from public, anon;
grant execute on function public.nextvo_admin_revenue_split(timestamptz,timestamptz) to authenticated;

comment on function public.nextvo_admin_revenue_split(timestamptz,timestamptz) is
  'Verified, pending, failed and refunded money plus order value and balances still owed. Only verified_ngn is revenue.';

-- -------------------------------------------------------------------------------------
-- Verification
--
-- Run these after applying. Each returns one row per check; the expectation is in the
-- text so a failed check is readable without a second query.
-- -------------------------------------------------------------------------------------
-- 1. Both functions exist with the expected result shape.
select 'by_day present' as check,
       count(*) = 1 as ok
from pg_proc where proname = 'nextvo_admin_verified_revenue_by_day';
select 'split present' as check,
       count(*) = 1 as ok
from pg_proc where proname = 'nextvo_admin_revenue_split';

-- 2. The daily bucket is now Lagos, not UTC. This payment is 23:30 UTC on 4 Dec, which
--    is 00:30 on 5 Dec in Lagos; it must appear on the 5th.
--    Expect revenue_date = 2026-12-05 (adjust the year/month to a real settled payment
--    before running, or leave it as a shape check).
-- select * from public.nextvo_admin_verified_revenue_by_day('2026-12-04T00:00:00Z','2026-12-06T00:00:00Z');

-- 3. The split agrees with the single-figure function: verified_ngn must equal
--    nextvo_admin_verified_revenue over the same window when both use verified_at.
-- select s.verified_ngn,
--        (select public.nextvo_admin_verified_revenue('2026-12-01T00:00:00Z','2026-12-08T00:00:00Z')) as single_figure,
--        s.verified_ngn = (select public.nextvo_admin_verified_revenue('2026-12-01T00:00:00Z','2026-12-08T00:00:00Z')) as agree
-- from public.nextvo_admin_revenue_split('2026-12-01T00:00:00Z','2026-12-08T00:00:00Z') s;
--    NOTE: this check compares against a verified_at window, so run the split with the
--    same kind of window. If it disagrees, a ledger row's created_at and verified_at
--    fall on opposite sides of the boundary, which is worth knowing.

-- -------------------------------------------------------------------------------------
-- Rollback (commented; these functions are read-only and dropping them loses no data)
-- -------------------------------------------------------------------------------------
-- drop function if exists public.nextvo_admin_revenue_split(timestamptz,timestamptz);
-- -- To undo fix 1, re-apply the previous body from supabase/admin-setup.sql lines 464-480,
-- -- which grouped by (p.verified_at at time zone 'UTC')::date.
