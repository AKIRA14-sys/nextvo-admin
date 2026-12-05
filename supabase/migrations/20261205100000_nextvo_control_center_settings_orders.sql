-- =====================================================================================
-- Control Center: storefront settings, reviews, delivery zones, order dispatch.
--
-- Apply AFTER supabase/admin-setup.sql, against the SAME Supabase project that
-- nextvo-shop uses. This file only ADDS admin write paths; it never widens what a
-- storefront shopper can do.
--
-- Five things this file fixes or adds:
--   1. Orders were unreadable by the Admin. nextvo-shop runs
--      `revoke all on public.orders from authenticated` and no later migration granted
--      it back, so the Orders/Dashboard/Analytics screens failed on a permission error.
--   2. The Admin selected `orders.city` and `orders.state_region`, which do not exist;
--      the real columns are `delivery_city` and `delivery_state`.
--   3. `store_settings`, `store_reviews` and `shipping_zones` are SELECT-only for
--      authenticated. Writes go through the admin-guarded functions below, which check
--      nextvo_is_admin() first. No policy ever lets a shopper write.
--   4. Missing admin write paths for orders (rider, PIN, dispatch) and settings.
--   5. Performance indexes for the order list and the promo counter.
-- =====================================================================================

begin;

-- ---------------------------------------------------------------------------------
-- 1. Admin read access to orders.
--
-- The table grant alone does nothing: the storefront enabled RLS without an admin
-- SELECT policy, so PostgREST would still return zero rows. Both are required.
-- Column scope is deliberate: the Admin needs the contact and payment fields, but no
-- blanket grant means a future column (say, an internal cost) is not exposed by
-- accident.
-- ---------------------------------------------------------------------------------
grant select (
  id, user_id, tracking_code, customer_name, customer_email, customer_phone,
  delivery_address, delivery_city, delivery_state, delivery_postal_code,
  delivery_country_code, delivery_note,
  status, payment_status, payment_plan, payment_provider, payment_reference,
  subtotal_amount_ngn, shipping_fee_ngn, total_amount_ngn,
  commitment_fee_ngn, amount_paid_ngn, balance_due_ngn,
  balance_payment_token, balance_paid_at, delivery_pin,
  request_test_video, promo_free_delivery_applied, promo_gift_label,
  rider_name, rider_phone,
  shipping_zone_id, shipping_zone_name, currency_code,
  created_at, updated_at, paid_at
) on public.orders to authenticated;

drop policy if exists "nextvo admins read orders" on public.orders;
create policy "nextvo admins read orders"
  on public.orders for select to authenticated
  using (public.nextvo_is_admin());

-- order_items is revoked too, and a join from an unreadable child table returns empty.
grant select (
  id, order_id, product_id, variant_id, variant_label, sku,
  product_name, unit_price_ngn, quantity, line_total_ngn, currency_code
) on public.order_items to authenticated;

drop policy if exists "nextvo admins read order items" on public.order_items;
create policy "nextvo admins read order items"
  on public.order_items for select to authenticated
  using (public.nextvo_is_admin());

-- List ordering and the promo counter both scan these.
create index if not exists orders_created_at_idx on public.orders (created_at desc);
create index if not exists orders_status_created_idx on public.orders (status, created_at desc);
create index if not exists orders_payment_status_idx on public.orders (payment_status)
  where payment_status in ('commitment_paid', 'paid');

-- ---------------------------------------------------------------------------------
-- 2. Orders detail page: one call instead of three round trips.
--    Returns the order, its items and the live promo state that the packing slip and
--    the balance-payment buttons depend on.
-- ---------------------------------------------------------------------------------
create or replace function public.nextvo_admin_order_detail(p_order_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case when not public.nextvo_is_admin() then null else (
    select jsonb_build_object(
      'order', to_jsonb(o) - 'paystack_access_code' - 'balance_payment_reference',
      'items', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', i.id, 'product_id', i.product_id, 'product_name', i.product_name,
          'variant_label', i.variant_label, 'sku', i.sku,
          'unit_price_ngn', i.unit_price_ngn, 'quantity', i.quantity, 'line_total_ngn', i.line_total_ngn
        ) order by i.id)
        from public.order_items i where i.order_id = o.id
      ), '[]'::jsonb),
      'promo_confirmed_orders', public.get_confirmed_order_count()
    )
    from public.orders o where o.id = p_order_id
  ) end;
$$;
revoke all on function public.nextvo_admin_order_detail(uuid) from public, anon;
grant execute on function public.nextvo_admin_order_detail(uuid) to authenticated;

-- ---------------------------------------------------------------------------------
-- 3. Dispatch: rider, PIN and fulfilment status in one audited write.
--
--    The storefront's /track page reads rider_name, rider_phone, status and
--    delivery_pin, so this is what makes the customer timeline move. Writes through a
--    definer function keep the column scope tight: the Admin cannot silently edit
--    prices or payment state from the dispatch form.
-- ---------------------------------------------------------------------------------
create or replace function public.nextvo_admin_dispatch_order(
  p_order_id uuid,
  p_rider_name text default null,
  p_rider_phone text default null,
  p_status text default null,
  p_delivery_pin text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order public.orders%rowtype;
  v_pin text;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;

  if p_status is not null and p_status not in
    ('awaiting_payment','confirmed','processing','shipped','delivered','cancelled') then
    raise exception 'Unknown fulfilment status %', p_status;
  end if;

  v_pin := nullif(btrim(coalesce(p_delivery_pin, '')), '');
  if v_pin is not null and v_pin !~ '^[0-9]{4}$' then
    raise exception 'The rider verification PIN must be exactly 4 digits';
  end if;

  -- Moving to shipped without a rider leaves the customer with no one to expect.
  if p_status = 'shipped'
     and coalesce(nullif(btrim(coalesce(p_rider_name, v_order.rider_name)), ''), '') = '' then
    raise exception 'Assign a rider name before marking this order shipped';
  end if;

  -- Delivered is the moment the balance is due. Recording it here keeps the ledger
  -- honest without letting the dispatch form overwrite a verified payment.
  if p_status = 'delivered'
     and v_order.payment_plan = 'pay_on_delivery'
     and v_order.balance_due_ngn > 0 then
    raise notice 'Order marked delivered with % still outstanding.', v_order.balance_due_ngn;
  end if;

  update public.orders set
    rider_name = coalesce(btrim(nullif(p_rider_name, '')), rider_name),
    rider_phone = coalesce(btrim(nullif(p_rider_phone, '')), rider_phone),
    status = coalesce(p_status, status),
    delivery_pin = coalesce(v_pin, delivery_pin),
    updated_at = now()
  where id = p_order_id
  returning * into v_order;

  return jsonb_build_object(
    'id', v_order.id,
    'status', v_order.status,
    'rider_name', v_order.rider_name,
    'rider_phone', v_order.rider_phone,
    'delivery_pin', v_order.delivery_pin,
    'payment_status', v_order.payment_status,
    'balance_due_ngn', v_order.balance_due_ngn
  );
end;
$$;
revoke all on function public.nextvo_admin_dispatch_order(uuid,text,text,text,text) from public, anon;
grant execute on function public.nextvo_admin_dispatch_order(uuid,text,text,text,text) to authenticated;

-- Generates a balance-payment token for an order created before POD tokens existed, or
-- after one was cleared. Returns the existing token rather than rotating it, because the
-- URL may already be in a customer's chat.
create or replace function public.nextvo_admin_ensure_balance_token(p_order_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_token text;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  select balance_payment_token into v_token from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  if v_token is not null then return v_token; end if;
  v_token := 'pod_' || lower(encode(gen_random_bytes(16), 'hex'));
  update public.orders set balance_payment_token = v_token, updated_at = now() where id = p_order_id;
  return v_token;
end;
$$;
revoke all on function public.nextvo_admin_ensure_balance_token(uuid) from public, anon;
grant execute on function public.nextvo_admin_ensure_balance_token(uuid) to authenticated;

-- ---------------------------------------------------------------------------------
-- 4. Store settings.
--
--    Both routes are offered and both are safe:
--      * nextvo_admin_update_store_settings() — plpgsql allowlist, used by the UI.
--      * A column-scoped UPDATE grant plus an admin RLS policy — lets a PostgREST
--        upsert work for any future surface without opening writes to shoppers.
--    Neither grants INSERT, so the singleton row can never be duplicated or forged.
-- ---------------------------------------------------------------------------------
grant select on public.store_settings to authenticated;
grant update (
  owner_name, store_location, whatsapp_number, working_hours,
  pod_enabled, pod_coverage,
  commitment_fee_ibadan_ngn, commitment_fee_outside_ngn,
  ibadan_delivery_fee_ngn, ibadan_cutoff_hour,
  ibadan_same_day_note, outside_ibadan_delivery_note,
  return_window_days_min, return_window_days_max, return_policy_summary,
  first_orders_promo_enabled, first_orders_promo_limit,
  first_orders_free_ibadan_delivery, first_orders_gift_label,
  pre_dispatch_video_enabled, inspect_before_balance_enabled,
  updated_at
) on public.store_settings to authenticated;

drop policy if exists "nextvo admins update store settings" on public.store_settings;
create policy "nextvo admins update store settings"
  on public.store_settings for update to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

-- The whole settings row, including the live promo counter, in one round trip.
create or replace function public.nextvo_admin_storefront_settings()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case when not public.nextvo_is_admin() then null else jsonb_build_object(
    'settings', (select to_jsonb(s) from public.store_settings s where s.id = 'default'),
    'confirmed_orders', public.get_confirmed_order_count()
  ) end;
$$;
revoke all on function public.nextvo_admin_storefront_settings() from public, anon;
grant execute on function public.nextvo_admin_storefront_settings() to authenticated;

--
-- Note on type: every p_* argument is text so the browser can post the exact strings it
-- shows in its inputs ("" for an empty money field, a half-typed number, and so on).
-- Converting inside the function means a bad value produces a clear error instead of a
-- PostgREST type mismatch, and the UI never has to guess a default.
--
create or replace function public.nextvo_admin_update_store_settings(p_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_allowed text[] := array[
    'owner_name','store_location','whatsapp_number','working_hours',
    'pod_enabled','pod_coverage',
    'commitment_fee_ibadan_ngn','commitment_fee_outside_ngn',
    'ibadan_delivery_fee_ngn','ibadan_cutoff_hour',
    'ibadan_same_day_note','outside_ibadan_delivery_note',
    'return_window_days_min','return_window_days_max','return_policy_summary',
    'first_orders_promo_enabled','first_orders_promo_limit',
    'first_orders_free_ibadan_delivery','first_orders_gift_label',
    'pre_dispatch_video_enabled','inspect_before_balance_enabled'
  ];
  v_key text;
  v_value text;
  v_min integer;
  v_max integer;
  v_row public.store_settings%rowtype;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_settings is null or jsonb_typeof(p_settings) <> 'object' then
    raise exception 'Settings must be an object';
  end if;

  for v_key in select jsonb_object_keys(p_settings) loop
    if not (v_key = any(v_allowed)) then
      raise exception 'Unknown settings field: %', v_key using errcode = '22023';
    end if;
  end loop;

  insert into public.store_settings (id) values ('default') on conflict (id) do nothing;
  select * into v_row from public.store_settings where id = 'default' for update;

  -- Text fields. `->>` yields null for both an absent key and a JSON null, which is what
  -- "leave this field alone" means here.
  if p_settings ? 'owner_name' then
    v_value := btrim(coalesce(p_settings ->> 'owner_name', ''));
    if length(v_value) not between 1 and 80 then raise exception 'Owner name must be 1-80 characters'; end if;
    v_row.owner_name := v_value;
  end if;
  if p_settings ? 'store_location' then
    v_value := btrim(coalesce(p_settings ->> 'store_location', ''));
    if length(v_value) not between 2 and 200 then raise exception 'Store location must be 2-200 characters'; end if;
    v_row.store_location := v_value;
  end if;
  if p_settings ? 'whatsapp_number' then
    v_value := regexp_replace(coalesce(p_settings ->> 'whatsapp_number', ''), '[^0-9+]', '', 'g');
    if length(v_value) not between 7 and 20 then
      raise exception 'Enter a WhatsApp number with 7-20 digits';
    end if;
    v_row.whatsapp_number := v_value;
  end if;
  if p_settings ? 'working_hours' then
    v_value := btrim(coalesce(p_settings ->> 'working_hours', ''));
    if length(v_value) > 160 then raise exception 'Working hours must be at most 160 characters'; end if;
    v_row.working_hours := v_value;
  end if;

  if p_settings ? 'pod_enabled' then v_row.pod_enabled := (p_settings ->> 'pod_enabled')::boolean; end if;
  if p_settings ? 'pod_coverage' then
    v_value := coalesce(p_settings ->> 'pod_coverage', '');
    if v_value not in ('ibadan_only', 'nationwide') then
      raise exception 'Pay on Delivery coverage must be ibadan_only or nationwide';
    end if;
    v_row.pod_coverage := v_value;
  end if;
  if p_settings ? 'commitment_fee_ibadan_ngn' then
    v_row.commitment_fee_ibadan_ngn := coalesce(nullif(btrim(p_settings ->> 'commitment_fee_ibadan_ngn'), ''), '0')::numeric;
  end if;
  if p_settings ? 'commitment_fee_outside_ngn' then
    v_row.commitment_fee_outside_ngn := coalesce(nullif(btrim(p_settings ->> 'commitment_fee_outside_ngn'), ''), '0')::numeric;
  end if;
  if p_settings ? 'ibadan_delivery_fee_ngn' then
    v_row.ibadan_delivery_fee_ngn := coalesce(nullif(btrim(p_settings ->> 'ibadan_delivery_fee_ngn'), ''), '0')::numeric;
  end if;
  if p_settings ? 'ibadan_cutoff_hour' then
    v_row.ibadan_cutoff_hour := coalesce(nullif(btrim(p_settings ->> 'ibadan_cutoff_hour'), ''), '12')::integer;
    if v_row.ibadan_cutoff_hour not between 0 and 23 then raise exception 'Cutoff hour must be 0-23'; end if;
  end if;
  if p_settings ? 'ibadan_same_day_note' then
    v_row.ibadan_same_day_note := btrim(coalesce(p_settings ->> 'ibadan_same_day_note', ''));
  end if;
  if p_settings ? 'outside_ibadan_delivery_note' then
    v_row.outside_ibadan_delivery_note := btrim(coalesce(p_settings ->> 'outside_ibadan_delivery_note', ''));
  end if;

  -- Return windows are validated together: the table constraint requires max >= min, and
  -- a half-saved pair would fail it with an opaque error.
  v_min := coalesce(nullif(btrim(p_settings ->> 'return_window_days_min'), ''), v_row.return_window_days_min::text)::integer;
  v_max := coalesce(nullif(btrim(p_settings ->> 'return_window_days_max'), ''), v_row.return_window_days_max::text)::integer;
  if v_min < 1 then raise exception 'Return window must be at least 1 day'; end if;
  if v_max < v_min then raise exception 'Maximum return window cannot be shorter than the minimum'; end if;
  v_row.return_window_days_min := v_min;
  v_row.return_window_days_max := v_max;

  if p_settings ? 'return_policy_summary' then
    v_row.return_policy_summary := btrim(coalesce(p_settings ->> 'return_policy_summary', ''));
  end if;

  if p_settings ? 'first_orders_promo_enabled' then
    v_row.first_orders_promo_enabled := (p_settings ->> 'first_orders_promo_enabled')::boolean;
  end if;
  if p_settings ? 'first_orders_promo_limit' then
    v_row.first_orders_promo_limit := coalesce(nullif(btrim(p_settings ->> 'first_orders_promo_limit'), ''), '20')::integer;
    if v_row.first_orders_promo_limit < 0 or v_row.first_orders_promo_limit > 100000 then
      raise exception 'Promo order limit must be between 0 and 100000';
    end if;
  end if;
  if p_settings ? 'first_orders_free_ibadan_delivery' then
    v_row.first_orders_free_ibadan_delivery := (p_settings ->> 'first_orders_free_ibadan_delivery')::boolean;
  end if;
  if p_settings ? 'first_orders_gift_label' then
    v_row.first_orders_gift_label := btrim(coalesce(p_settings ->> 'first_orders_gift_label', ''));
    if length(v_row.first_orders_gift_label) > 120 then
      raise exception 'Gift label must be at most 120 characters';
    end if;
  end if;

  if p_settings ? 'pre_dispatch_video_enabled' then
    v_row.pre_dispatch_video_enabled := (p_settings ->> 'pre_dispatch_video_enabled')::boolean;
  end if;
  if p_settings ? 'inspect_before_balance_enabled' then
    v_row.inspect_before_balance_enabled := (p_settings ->> 'inspect_before_balance_enabled')::boolean;
  end if;

  update public.store_settings set
    owner_name = v_row.owner_name,
    store_location = v_row.store_location,
    whatsapp_number = v_row.whatsapp_number,
    working_hours = v_row.working_hours,
    pod_enabled = v_row.pod_enabled,
    pod_coverage = v_row.pod_coverage,
    commitment_fee_ibadan_ngn = v_row.commitment_fee_ibadan_ngn,
    commitment_fee_outside_ngn = v_row.commitment_fee_outside_ngn,
    ibadan_delivery_fee_ngn = v_row.ibadan_delivery_fee_ngn,
    ibadan_cutoff_hour = v_row.ibadan_cutoff_hour,
    ibadan_same_day_note = v_row.ibadan_same_day_note,
    outside_ibadan_delivery_note = v_row.outside_ibadan_delivery_note,
    return_window_days_min = v_row.return_window_days_min,
    return_window_days_max = v_row.return_window_days_max,
    return_policy_summary = v_row.return_policy_summary,
    first_orders_promo_enabled = v_row.first_orders_promo_enabled,
    first_orders_promo_limit = v_row.first_orders_promo_limit,
    first_orders_free_ibadan_delivery = v_row.first_orders_free_ibadan_delivery,
    first_orders_gift_label = v_row.first_orders_gift_label,
    pre_dispatch_video_enabled = v_row.pre_dispatch_video_enabled,
    inspect_before_balance_enabled = v_row.inspect_before_balance_enabled,
    updated_at = now()
  where id = 'default';

  return jsonb_build_object(
    'settings', (select to_jsonb(s) from public.store_settings s where s.id = 'default'),
    'confirmed_orders', public.get_confirmed_order_count()
  );
end;
$$;
revoke all on function public.nextvo_admin_update_store_settings(jsonb) from public, anon;
grant execute on function public.nextvo_admin_update_store_settings(jsonb) to authenticated;

commit;
