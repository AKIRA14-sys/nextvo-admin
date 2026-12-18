-- =====================================================================================
-- PRE-ORDER CAPTURE AND CONFIGURATION — the write paths. (Part 2 of the pre-order brief.)
--
-- Part 1 added the columns and the status vocabulary. This file adds the four things
-- that make them real, plus the one view the Admin screens and Zenitsu read counts from.
--
--   1. A status rule that tells the truth: a pre-order item's status is NULL until a
--      payment has actually been verified, and an in-stock item never carries a
--      pre-order status at all.
--
--   2. nextvo_admin_save_product_preorder() — the single writer for a product's
--      fulfilment mode, delivery window, message and private supplier costs. It is
--      SECURITY DEFINER and checks nextvo_is_admin() first, so a browser session can
--      only change these fields through one validated path. Profit is never an input:
--      it is derived from the generated total and the price, so nothing here can be
--      used to claim a margin.
--
--   3. A capture trigger on order_items: the fulfilment snapshot is taken at purchase,
--      by the database, whoever created the order. The storefront does not need to know
--      this table exists, and a future writer cannot forget to call it. It only acts
--      when the product is actually a pre-order, so every existing and future in-stock
--      order is untouched.
--
--   4. A confirmation trigger on nextvo_verified_payments: the status moves to
--      preorder_confirmed only from the signed payment ledger — never from
--      orders.payment_status, which is client-informed and therefore not evidence of
--      anything. The trigger is idempotent: a re-delivered webhook finds no rows still
--      waiting and writes no second event.
--
--   5. nextvo_preorder_product_counts — per-product pre-order counts for the threshold,
--      counting only rows whose status is not null and not cancelled/refunded, i.e.
--      orders that were really paid and have not been stopped.
--
-- Nothing here deletes or rewrites an existing order, and no existing product becomes a
-- pre-order: the capture trigger reads fulfilment_type, which Part 1 defaulted to
-- 'in_stock' for every existing row.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. The honest status rule.
--
--     Part 1 required a status on every pre-order row, which is true only after payment.
--     A row is created at purchase, before anyone has paid, so requiring a status there
--     would force the database to assert a confirmation that has not happened.
--
--     NULL now means exactly one thing: captured, payment not yet verified. The count
--     view and every dashboard query exclude NULL, so an unpaid order can never appear
--     as a confirmed pre-order.
--
--     The other half of the rule stays: an in-stock item must not wear a pre-order
--     status, because its journey is the existing order dispatch, not this workflow.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_order_item_fulfilment
  drop constraint if exists nextvo_order_item_fulfilment_status_required;
alter table public.nextvo_order_item_fulfilment
  add constraint nextvo_order_item_fulfilment_status_required
  check (fulfilment_type <> 'in_stock' or status is null);

-- -------------------------------------------------------------------------------------
-- 2. The product configuration writer.
--
--     One function for both "create a pre-order product" and "edit one", so the importer,
--     the product editor and any future surface validate identically. Inputs are
--     validated here as well as by the table checks: a clear message beats a constraint
--     name, and the window rule (min <= max, both non-negative) is a business rule worth
--     stating in words.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_admin_save_product_preorder(
  p_product_id uuid,
  p_config jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  -- Fields ABSENT from p_config keep their current value; fields present are replaced
  -- (including an explicit JSON null, which clears a cost). This is what lets a caller
  -- flip one switch — "accepting pre-orders" — without silently resetting the delivery
  -- window, the message and the supplier costs it did not mention.
  v_mode text;
  v_enabled boolean;
  v_min integer;
  v_max integer;
  v_message text;
  v_cost numeric;
  v_shipping numeric;
  v_total numeric;
  v_current_mode text;
  v_current_enabled boolean;
  v_current_min integer;
  v_current_max integer;
  v_current_message text;
  v_current_cost numeric;
  v_current_shipping numeric;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if p_product_id is null then
    raise exception 'A product is required.';
  end if;

  select p.fulfilment_type, p.preorder_enabled, p.preorder_delivery_min_days, p.preorder_delivery_max_days,
         p.preorder_message, d.preorder_supplier_cost_ngn, d.preorder_supplier_shipping_cost_ngn
    into v_current_mode, v_current_enabled, v_current_min, v_current_max,
         v_current_message, v_current_cost, v_current_shipping
  from public.products p
  left join public.nextvo_admin_product_details d on d.product_id = p.id
  where p.id = p_product_id
  for update of p;

  if not found then
    raise exception 'Product not found.';
  end if;

  -- An omitted field keeps its current value rather than falling back to a default:
  -- a caller that mentions only `preorder_enabled` must not be able to reset the
  -- fulfilment mode, and one that mentions only the mode must not unpause a product
  -- that was deliberately paused.
  v_mode := case
    when p_config ? 'fulfilment_type' and nullif(trim(coalesce(p_config ->> 'fulfilment_type', '')), '') is not null
      then nullif(trim(coalesce(p_config ->> 'fulfilment_type', '')), '')
    else coalesce(v_current_mode, 'in_stock')
  end;
  v_enabled := case
    when p_config ? 'preorder_enabled' then coalesce(nullif(p_config ->> 'preorder_enabled', '')::boolean, false)
    else coalesce(v_current_enabled, false)
  end;
  v_min := case
    when p_config ? 'preorder_delivery_min_days' and nullif(p_config ->> 'preorder_delivery_min_days', '') is not null
      then nullif(p_config ->> 'preorder_delivery_min_days', '')::integer
    else coalesce(v_current_min, 14)
  end;
  v_max := case
    when p_config ? 'preorder_delivery_max_days' and nullif(p_config ->> 'preorder_delivery_max_days', '') is not null
      then nullif(p_config ->> 'preorder_delivery_max_days', '')::integer
    else coalesce(v_current_max, 25)
  end;
  v_message := case
    when p_config ? 'preorder_message' then coalesce(p_config ->> 'preorder_message', '')
    else coalesce(v_current_message, '')
  end;
  v_cost := case
    when p_config ? 'preorder_supplier_cost_ngn' then nullif(p_config ->> 'preorder_supplier_cost_ngn', '')::numeric
    else v_current_cost
  end;
  v_shipping := case
    when p_config ? 'preorder_supplier_shipping_cost_ngn' then nullif(p_config ->> 'preorder_supplier_shipping_cost_ngn', '')::numeric
    else v_current_shipping
  end;

  if v_mode not in ('in_stock', 'pre_order') then
    raise exception 'Fulfilment type must be either in_stock or pre_order.';
  end if;
  if v_min is null or v_min < 0 then
    raise exception 'The minimum delivery days must be zero or more.';
  end if;
  if v_max is null or v_max < v_min then
    raise exception 'The maximum delivery days must be greater than or equal to the minimum (got % to %).', v_min, v_max;
  end if;
  if v_cost is not null and v_cost < 0 then
    raise exception 'Supplier product cost cannot be negative.';
  end if;
  if v_shipping is not null and v_shipping < 0 then
    raise exception 'Supplier shipping cost cannot be negative.';
  end if;
  if length(v_message) > 1000 then
    raise exception 'The pre-order message must be 1000 characters or fewer.';
  end if;

  -- The row is already locked by the read above.
  update public.products
     set fulfilment_type = v_mode,
         preorder_enabled = v_enabled,
         preorder_delivery_min_days = v_min,
         preorder_delivery_max_days = v_max,
         preorder_message = v_message,
         updated_at = now()
   where id = p_product_id;

  insert into public.nextvo_admin_product_details as details
    (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn, updated_by, updated_at)
  values
    (p_product_id, v_cost, v_shipping, auth.uid(), now())
  on conflict (product_id) do update
    set preorder_supplier_cost_ngn = excluded.preorder_supplier_cost_ngn,
        preorder_supplier_shipping_cost_ngn = excluded.preorder_supplier_shipping_cost_ngn,
        updated_by = excluded.updated_by,
        updated_at = now();

  -- A breadcrumb in the existing product audit: who changed the pre-order configuration
  -- and when. The price columns stay null because a pre-order configuration change is
  -- not a price change, and filling them in would say otherwise.
  insert into public.nextvo_product_audit (product_id, changed_by, source, changed_at)
  values (p_product_id, auth.uid(), 'preorder_config', now());

  v_total := case
    when v_cost is null and v_shipping is null then null
    else coalesce(v_cost, 0) + coalesce(v_shipping, 0)
  end;

  return jsonb_build_object(
    'product_id', p_product_id,
    'fulfilment_type', v_mode,
    'preorder_enabled', v_enabled,
    'preorder_delivery_min_days', v_min,
    'preorder_delivery_max_days', v_max,
    'preorder_message', v_message,
    'preorder_supplier_cost_ngn', v_cost,
    'preorder_supplier_shipping_cost_ngn', v_shipping,
    'preorder_total_supplier_cost_ngn', v_total
  );
end;
$$;

revoke all on function public.nextvo_admin_save_product_preorder(uuid, jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product_preorder(uuid, jsonb) to authenticated;

-- -------------------------------------------------------------------------------------
-- 2b. Pre-order -> in-stock conversion.
--
--     Reaching the sales threshold does NOT mean stock exists, so this function refuses
--     to run without an explicit physical-arrival confirmation and a whole, positive
--     quantity typed by an administrator. The quantity is their statement about the
--     world; nothing here derives it, and nothing here touches an existing order — every
--     captured fulfilment row keeps the mode it was placed with.
--
--     Stock is written through the same inventory-history table the product editor uses,
--     so the change appears in Inventory's audit trail rather than only on the product.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_admin_convert_preorder_to_stock(
  p_product_id uuid,
  p_stock_quantity integer
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_previous integer;
  v_name text;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_product_id is null then
    raise exception 'A product is required.';
  end if;
  if p_stock_quantity is null or p_stock_quantity < 1 then
    raise exception 'Enter how many units physically arrived; zero units is not a conversion.';
  end if;
  if p_stock_quantity > 1000000 then
    raise exception 'That stock quantity is implausibly large. Enter the real count.';
  end if;

  select stock_quantity, name into v_previous, v_name
  from public.products
  where id = p_product_id
  for update;

  if not found then
    raise exception 'Product not found.';
  end if;

  if not exists (select 1 from public.products where id = p_product_id and fulfilment_type = 'pre_order') then
    raise exception 'This product is not a pre-order, so there is nothing to convert.';
  end if;

  update public.products
     set fulfilment_type = 'in_stock',
         preorder_enabled = false,
         stock_quantity = p_stock_quantity,
         updated_at = now()
   where id = p_product_id;

  insert into public.nextvo_inventory_history
    (product_id, previous_quantity, change_quantity, new_quantity, reason, adjusted_by)
  values
    (p_product_id, coalesce(v_previous, 0), p_stock_quantity - coalesce(v_previous, 0), p_stock_quantity,
     'Physical stock arrived; converted from Pre-Order to In-Stock', auth.uid());

  insert into public.nextvo_product_audit (product_id, changed_by, source, changed_at)
  values (p_product_id, auth.uid(), 'preorder_conversion', now());

  return jsonb_build_object(
    'product_id', p_product_id,
    'name', v_name,
    'fulfilment_type', 'in_stock',
    'preorder_enabled', false,
    'stock_quantity', p_stock_quantity,
    'previous_stock_quantity', coalesce(v_previous, 0)
  );
end;
$$;

revoke all on function public.nextvo_admin_convert_preorder_to_stock(uuid, integer) from public, anon;
grant execute on function public.nextvo_admin_convert_preorder_to_stock(uuid, integer) to authenticated;

-- -------------------------------------------------------------------------------------
-- 3. Capture at purchase.
--
--     SECURITY DEFINER because the writer of an order item may be a role that cannot read
--     the private cost columns, and the snapshot must still be correct. The function
--     only ever inserts one row for the item and never touches money on the order.
--
--     Costs are copied as they stand, including NULL: an unknown cost stays unknown.
--     Writing 0 instead would turn "we do not know" into "it was free", and the profit
--     figure would then claim the whole selling price as margin.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_capture_preorder_fulfilment()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_min integer;
  v_max integer;
  v_message text;
  v_cost numeric;
  v_shipping numeric;
  v_total numeric;
begin
  if new.product_id is null then
    return new;
  end if;

  select p.preorder_delivery_min_days, p.preorder_delivery_max_days, p.preorder_message
    into v_min, v_max, v_message
  from public.products p
  where p.id = new.product_id;

  if not found then
    return new;
  end if;
  -- The whole trigger exists for this one condition. Every in-stock order passes through
  -- here and does nothing.
  perform 1 from public.products p where p.id = new.product_id and p.fulfilment_type = 'pre_order';
  if not found then
    return new;
  end if;

  select d.preorder_supplier_cost_ngn, d.preorder_supplier_shipping_cost_ngn
    into v_cost, v_shipping
  from public.nextvo_admin_product_details d
  where d.product_id = new.product_id;

  v_total := case
    when v_cost is null and v_shipping is null then null
    else coalesce(v_cost, 0) + coalesce(v_shipping, 0)
  end;

  insert into public.nextvo_order_item_fulfilment
    (order_item_id, order_id, fulfilment_type, supplier_cost_ngn, selling_price_ngn, estimated_profit_ngn,
     preorder_delivery_min_days, preorder_delivery_max_days, preorder_message, status)
  values
    (new.id, new.order_id, 'pre_order', v_total, new.unit_price_ngn,
     case when v_total is null then null else new.unit_price_ngn - v_total end,
     v_min, v_max, v_message, null)
  on conflict (order_item_id) do nothing;

  return new;
end;
$$;

drop trigger if exists nextvo_capture_preorder_fulfilment_trg on public.order_items;
create trigger nextvo_capture_preorder_fulfilment_trg
  after insert on public.order_items
  for each row
  execute function public.nextvo_capture_preorder_fulfilment();

revoke all on function public.nextvo_capture_preorder_fulfilment() from public, anon, authenticated;

-- -------------------------------------------------------------------------------------
-- 4. Confirmation, from the payment ledger only.
--
--     nextvo_verified_payments is written by the signed webhook (see
--     src/lib/server/payment-webhook.ts) and is the project's only trusted evidence of
--     payment. orders.payment_status is client-informed and is deliberately not read
--     here — a customer claiming "paid" must not be able to confirm a pre-order.
--
--     Idempotent by construction: only rows still NULL are updated, so a webhook retry
--     (or a second legitimate payment) updates nothing and logs nothing the second time.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_mark_preorder_confirmed()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_confirmed integer;
begin
  if new.status <> 'verified' or new.order_id is null then
    return new;
  end if;

  with updated as (
    update public.nextvo_order_item_fulfilment
       set status = 'preorder_confirmed',
           updated_at = now()
     where order_id = new.order_id
       and fulfilment_type = 'pre_order'
       and status is null
    returning order_item_id
  ),
  logged as (
    insert into public.nextvo_order_fulfilment_events
      (order_id, order_item_id, event_type, to_status, detail, actor_kind)
    select new.order_id, updated.order_item_id, 'payment_confirmed', 'preorder_confirmed',
           jsonb_build_object(
             'provider', new.provider,
             'payment_reference', new.payment_reference,
             'amount', new.amount,
             'currency_code', new.currency_code,
             'verified_at', new.verified_at
           ),
           'system'
    from updated
    returning id
  )
  select count(*) into v_confirmed from logged;

  -- v_confirmed is read so the statement has a destination; the idempotence comes from
  -- the `status is null` guard above, not from this count.
  if v_confirmed is null then
    v_confirmed := 0;
  end if;

  return new;
end;
$$;

drop trigger if exists nextvo_mark_preorder_confirmed_trg on public.nextvo_verified_payments;
create trigger nextvo_mark_preorder_confirmed_trg
  after insert or update on public.nextvo_verified_payments
  for each row
  when (new.status = 'verified' and new.order_id is not null)
  execute function public.nextvo_mark_preorder_confirmed();

revoke all on function public.nextvo_mark_preorder_confirmed() from public, anon, authenticated;

-- -------------------------------------------------------------------------------------
-- 5. Per-product pre-order counts.
--
--     security_invoker so the caller's row rules apply: a non-admin sees nothing, an
--     admin sees the same rows the order screens show. It reads only tables an admin can
--     already read, and never nextvo_verified_payments — payment truth is represented by
--     "has a status", which only the trigger in section 4 can grant.
--
--     "Successful" deliberately excludes cancelled and refunded: five orders that were
--     all refunded have not proved demand for anything.
-- -------------------------------------------------------------------------------------
create or replace view public.nextvo_preorder_product_counts
with (security_invoker = true) as
select
  oi.product_id,
  count(*) filter (where f.status is not null and f.status not in ('cancelled', 'refunded'))::integer as confirmed_paid_preorders,
  count(*) filter (where f.status is null)::integer                                                   as awaiting_payment,
  count(*) filter (where f.status = 'waiting_to_order')::integer                                      as waiting_to_order,
  count(*) filter (where f.status in ('ordered_from_supplier', 'awaiting_supplier_dispatch'))::integer as with_supplier,
  count(*) filter (where f.status = 'in_transit_from_china')::integer                                  as in_transit,
  count(*) filter (where f.status in ('arrived_in_nigeria', 'with_speedaf', 'out_for_delivery'))::integer as in_nigeria,
  count(*) filter (where f.status = 'delayed')::integer                                                as delayed,
  count(*) filter (where f.status = 'delivered')::integer                                              as delivered,
  count(*) filter (where f.status in ('cancelled', 'refunded'))::integer                               as stopped,
  count(*)::integer                                                                                   as total_captured
from public.order_items oi
join public.nextvo_order_item_fulfilment f on f.order_item_id = oi.id
where oi.product_id is not null
  and f.fulfilment_type = 'pre_order'
group by oi.product_id;

revoke all on public.nextvo_preorder_product_counts from anon, authenticated, public;
grant select on public.nextvo_preorder_product_counts to authenticated;

-- -------------------------------------------------------------------------------------
-- 6. The pre-order settings row.
--
--     Same key/value table the low-stock threshold already uses, so the threshold has one
--     home instead of a constant in three files. Seeded with ON CONFLICT DO NOTHING: if
--     the owner has already tuned it, this migration must not reset it.
-- -------------------------------------------------------------------------------------
insert into public.nextvo_store_settings (key, value)
values ('preorder', '{"sales_threshold": 5}'::jsonb)
on conflict (key) do nothing;

commit;
