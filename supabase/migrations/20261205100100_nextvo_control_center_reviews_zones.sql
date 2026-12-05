-- =====================================================================================
-- Control Center part 2: honest customer reviews and delivery zones.
-- Apply after 20261205100000_nextvo_control_center_settings_orders.sql.
--
-- Both tables are SELECT-only for authenticated shoppers. Writes here are
-- admin-guarded definer functions, so the storefront's read policy is never widened.
-- =====================================================================================

begin;

-- ---------------------------------------------------------------------------------
-- Reviews. 50 slots, seeded 1-5 as clearly-labelled placeholders by the storefront
-- migration. Nothing in this file ever invents a customer name or a review body.
-- ---------------------------------------------------------------------------------
grant select on public.store_reviews to authenticated;

create or replace function public.nextvo_admin_list_reviews()
returns setof public.store_reviews
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select * from public.store_reviews
  where public.nextvo_is_admin()
  order by slot_number;
$$;
revoke all on function public.nextvo_admin_list_reviews() from public, anon;
grant execute on function public.nextvo_admin_list_reviews() to authenticated;

-- Saves whichever fields the card sent. Null means "leave as-is" so toggling `active`
-- from a collapsed list cannot blank a review body that was never loaded.
create or replace function public.nextvo_admin_save_review(
  p_slot_number integer,
  p_active boolean default null,
  p_is_placeholder boolean default null,
  p_customer_name text default null,
  p_customer_location text default null,
  p_customer_photo_url text default null,
  p_rating integer default null,
  p_review_text text default null,
  p_verified_purchase boolean default null
)
returns public.store_reviews
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.store_reviews%rowtype;
  v_name text;
  v_text text;
  v_photo text;
  v_placeholder boolean;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_slot_number is null or p_slot_number not between 1 and 50 then
    raise exception 'Review slot must be between 1 and 50';
  end if;

  select * into v_row from public.store_reviews where slot_number = p_slot_number for update;
  if not found then
    insert into public.store_reviews (slot_number) values (p_slot_number) returning * into v_row;
  end if;

  v_placeholder := coalesce(p_is_placeholder, v_row.is_placeholder);
  v_name := coalesce(nullif(btrim(coalesce(p_customer_name, '')), ''), v_row.customer_name);
  v_text := coalesce(nullif(btrim(coalesce(p_review_text, '')), ''), v_row.review_text);
  v_photo := case when p_customer_photo_url is null then v_row.customer_photo_url
                  else nullif(btrim(p_customer_photo_url), '') end;

  if length(v_name) > 80 then raise exception 'Customer name must be at most 80 characters'; end if;
  if length(v_text) > 2000 then raise exception 'Review text must be at most 2000 characters'; end if;

  -- A published review that still reads "[Customer Name]" is a fake review with extra
  -- steps. Refuse it rather than letting placeholder text reach the storefront.
  if not v_placeholder and (v_name like '[%' or v_text like '[%') then
    raise exception 'Replace the placeholder text before marking this a real buyer review';
  end if;
  if p_rating is not null and p_rating not between 1 and 5 then
    raise exception 'Rating must be between 1 and 5';
  end if;

  update public.store_reviews set
    is_placeholder = v_placeholder,
    customer_name = v_name,
    customer_location = coalesce(nullif(btrim(coalesce(p_customer_location, '')), ''), v_row.customer_location),
    customer_photo_url = v_photo,
    rating = coalesce(p_rating, v_row.rating),
    review_text = v_text,
    verified_purchase = coalesce(p_verified_purchase, v_row.verified_purchase),
    active = coalesce(p_active, v_row.active),
    updated_at = now()
  where slot_number = p_slot_number
  returning * into v_row;

  return v_row;
end;
$$;
revoke all on function public.nextvo_admin_save_review(integer,boolean,boolean,text,text,text,integer,text,boolean) from public, anon;
grant execute on function public.nextvo_admin_save_review(integer,boolean,boolean,text,text,text,integer,text,boolean) to authenticated;

-- Restores the storefront's own placeholder wording exactly, so "Reset" always produces
-- the same honest, obviously-unfilled state the seed migration created.
create or replace function public.nextvo_admin_reset_review(p_slot_number integer)
returns public.store_reviews
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_row public.store_reviews%rowtype;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  update public.store_reviews set
    is_placeholder = true,
    customer_name = '[Customer Name]',
    customer_location = 'Ibadan / Nigeria',
    customer_photo_url = null,
    rating = 5,
    review_text = '[Review Text — Reserved for real verified NEXTVO buyer feedback]',
    verified_purchase = false,
    active = true,
    updated_at = now()
  where slot_number = p_slot_number
  returning * into v_row;
  if not found then raise exception 'Review slot % not found', p_slot_number; end if;
  return v_row;
end;
$$;
revoke all on function public.nextvo_admin_reset_review(integer) from public, anon;
grant execute on function public.nextvo_admin_reset_review(integer) to authenticated;

-- ---------------------------------------------------------------------------------
-- Delivery zones.
--
-- `shipping_zones` has a partial unique index enforcing one active fallback per country
-- and checkout depends on that invariant (it is the catch-all rate). Both write paths
-- respect it explicitly so the operator gets a clear message instead of a 23505.
-- ---------------------------------------------------------------------------------
grant select on public.shipping_zones to authenticated;

create or replace function public.nextvo_admin_list_shipping_zones()
returns setof public.shipping_zones
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select * from public.shipping_zones
  where public.nextvo_is_admin()
  order by display_order, name;
$$;
revoke all on function public.nextvo_admin_list_shipping_zones() from public, anon;
grant execute on function public.nextvo_admin_list_shipping_zones() to authenticated;

create or replace function public.nextvo_admin_save_shipping_zone(
  p_id uuid default null,
  p_slug text default null,
  p_name text default null,
  p_states text[] default null,
  p_is_fallback boolean default null,
  p_fee_ngn numeric default null,
  p_free_shipping_threshold_ngn numeric default null,
  p_clear_free_shipping_threshold boolean default false,
  p_estimated_days_min integer default null,
  p_estimated_days_max integer default null,
  p_delivery_note text default null,
  p_display_order integer default null,
  p_active boolean default null
)
returns public.shipping_zones
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.shipping_zones%rowtype;
  v_slug text;
  v_name text;
  v_min integer;
  v_max integer;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if p_id is null then
    v_name := btrim(coalesce(p_name, ''));
    if length(v_name) < 2 then raise exception 'Give the zone a name'; end if;
    v_slug := coalesce(nullif(btrim(p_slug), ''), lower(regexp_replace(v_name, '[^a-zA-Z0-9]+', '-', 'g')));
    v_slug := trim(both '-' from regexp_replace(lower(v_slug), '[^a-z0-9]+', '-', 'g'));
    if v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
      raise exception 'The slug may only contain lowercase letters, numbers and single dashes';
    end if;
    insert into public.shipping_zones (
      slug, name, country_code, states, is_fallback, fee_ngn,
      free_shipping_threshold_ngn, estimated_days_min, estimated_days_max,
      delivery_note, display_order, active
    ) values (
      v_slug, v_name, 'NG', coalesce(p_states, '{}'::text[]), coalesce(p_is_fallback, false),
      coalesce(p_fee_ngn, 0), p_free_shipping_threshold_ngn, p_estimated_days_min, p_estimated_days_max,
      btrim(coalesce(p_delivery_note, '')), coalesce(p_display_order, 0), coalesce(p_active, true)
    ) returning * into v_row;
  else
    select * into v_row from public.shipping_zones where id = p_id for update;
    if not found then raise exception 'Shipping zone not found'; end if;

    v_min := coalesce(p_estimated_days_min, v_row.estimated_days_min);
    v_max := coalesce(p_estimated_days_max, v_row.estimated_days_max);
    if v_min is not null and v_max is not null and v_max < v_min then
      raise exception 'Maximum delivery days cannot be fewer than the minimum';
    end if;

    update public.shipping_zones set
      name = coalesce(nullif(btrim(coalesce(p_name, '')), ''), name),
      states = coalesce(p_states, states),
      is_fallback = coalesce(p_is_fallback, is_fallback),
      fee_ngn = coalesce(p_fee_ngn, fee_ngn),
      free_shipping_threshold_ngn = case
        when p_clear_free_shipping_threshold then null
        when p_free_shipping_threshold_ngn is not null then p_free_shipping_threshold_ngn
        else free_shipping_threshold_ngn end,
      estimated_days_min = v_min,
      estimated_days_max = v_max,
      delivery_note = coalesce(p_delivery_note, delivery_note),
      display_order = coalesce(p_display_order, display_order),
      active = coalesce(p_active, active),
      updated_at = now()
    where id = p_id
    returning * into v_row;
  end if;

  if v_row.fee_ngn is null or v_row.fee_ngn < 0 then raise exception 'Delivery fee cannot be negative'; end if;
  if length(coalesce(v_row.name, '')) > 120 then raise exception 'Zone name must be at most 120 characters'; end if;

  -- One active fallback per country: checkout picks it as the catch-all, and the table
  -- has a partial unique index that would otherwise fail with a 23505 the UI cannot
  -- explain.
  if v_row.active and v_row.is_fallback then
    if exists (
      select 1 from public.shipping_zones
      where country_code = v_row.country_code and active and is_fallback and id <> v_row.id
    ) then
      raise exception 'Another active fallback zone already covers %', v_row.country_code
        using hint = 'Switch the other fallback off, or save this zone as a specific-state zone.';
    end if;
  end if;

  return v_row;
exception
  when unique_violation then
    raise exception 'A zone with that slug already exists'
      using hint = 'Choose a different slug.';
end;
$$;
revoke all on function public.nextvo_admin_save_shipping_zone(uuid,text,text,text[],boolean,numeric,numeric,boolean,integer,integer,text,integer,boolean) from public, anon;
grant execute on function public.nextvo_admin_save_shipping_zone(uuid,text,text,text[],boolean,numeric,numeric,boolean,integer,integer,text,integer,boolean) to authenticated;

create or replace function public.nextvo_admin_toggle_shipping_zone(p_id uuid, p_active boolean)
returns public.shipping_zones
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_row public.shipping_zones%rowtype;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  update public.shipping_zones set active = p_active, updated_at = now()
  where id = p_id returning * into v_row;
  if not found then raise exception 'Shipping zone not found'; end if;
  return v_row;
end;
$$;
revoke all on function public.nextvo_admin_toggle_shipping_zone(uuid,boolean) from public, anon;
grant execute on function public.nextvo_admin_toggle_shipping_zone(uuid,boolean) to authenticated;

commit;
