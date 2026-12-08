-- =====================================================================================
-- STOREFRONT STUB — TEST FIXTURE ONLY.
--
-- The base commerce tables (products, orders, order_items, ...) live in the NEXTVO
-- storefront/repository and its Supabase project. They are not defined in this repo, so a
-- migration cannot be executed anywhere without them.
--
-- This file creates only the columns the admin SQL actually reads or references. It is
-- NOT the storefront schema, it is NOT applied to any database, and it must never be used
-- outside tests. If a column here does not exist in the real storefront schema, the test
-- that uses it proves nothing — so each column below is one that appears in a select list,
-- an insert, or a function body in this repository.
-- =====================================================================================

-- Column list taken verbatim from the INSERT in admin-setup.sql (nextvo_admin_save_product)
-- and from the select lists in src/lib/server/zenitsu/tools.ts.
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  category_id uuid,
  subcategory_id uuid,
  slug text not null default '',
  name text not null default '',
  description text not null default '',
  brand text,
  price_ngn numeric(12,2) not null default 0,
  compare_at_price_ngn numeric(12,2),
  currency_code text not null default 'NGN',
  image_url text,
  stock_quantity integer not null default 0,
  featured boolean not null default false,
  is_new_arrival boolean not null default false,
  active boolean not null default true,
  attributes jsonb,
  search_terms text,
  supplier_cost_ngn numeric(12,2),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  slug text not null default '',
  name text not null default '',
  description text,
  image_url text,
  display_order integer not null default 0,
  active boolean not null default true
);

create table if not exists public.subcategories (
  id uuid primary key default gen_random_uuid(),
  category_id uuid,
  slug text not null default '',
  name text not null default '',
  display_order integer not null default 0,
  active boolean not null default true
);

create table if not exists public.product_images (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  image_url text not null,
  alt_text text,
  sort_order integer not null default 0
);

create table if not exists public.product_variants (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  sku text,
  label text not null,
  options jsonb not null default '{}'::jsonb,
  price_ngn numeric(12,2),
  stock_quantity integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  tracking_code text not null default 'NV000000',
  customer_name text not null default '',
  customer_email text not null default '',
  customer_phone text,
  delivery_address text not null default '',
  delivery_city text not null default '',
  delivery_state text not null default '',
  delivery_note text not null default '',
  delivery_postal_code text,
  delivery_country_code text not null default 'NG',
  payment_provider text,
  payment_reference text,
  balance_paid_at timestamptz,
  paid_at timestamptz,
  shipping_zone_id uuid,
  currency_code text not null default 'NGN',
  delivery_pin text not null default '',
  status text not null default 'pending',
  payment_status text not null default 'pending',
  payment_plan text not null default 'pay_now',
  subtotal_amount_ngn numeric(12,2) not null default 0,
  shipping_fee_ngn numeric(12,2) not null default 0,
  total_amount_ngn numeric(12,2) not null default 0,
  commitment_fee_ngn numeric(12,2) not null default 0,
  amount_paid_ngn numeric(12,2) not null default 0,
  balance_due_ngn numeric(12,2) not null default 0,
  balance_payment_token text,
  request_test_video boolean not null default false,
  promo_free_delivery_applied boolean not null default false,
  promo_gift_label text not null default '',
  rider_name text not null default '',
  rider_phone text not null default '',
  shipping_zone_name text not null default '',
  admin_note text,
  follow_up_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Column list taken verbatim from the `grant select (...) on public.order_items` in
-- 20261205100000_nextvo_control_center_settings_orders.sql.
create table if not exists public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  product_id uuid,
  variant_id uuid,
  variant_label text,
  sku text,
  product_name text not null default '',
  unit_price_ngn numeric(12,2) not null default 0,
  quantity integer not null default 1,
  line_total_ngn numeric(12,2) not null default 0,
  currency_code text not null default 'NGN'
);

-- Verified payments are the source of truth for money actually received. Column names are
-- taken from the functions that read them (status, currency_code, verified_at, amount).
create table if not exists public.nextvo_verified_payments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid,
  amount numeric(12,2) not null default 0,
  currency_code text not null default 'NGN',
  status text not null default 'verified',
  reference text,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

-- Customers are auth.users plus a profile row in this project.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  full_name text,
  phone text,
  created_at timestamptz not null default now()
);

-- RLS on the stubbed tables, mirroring "admin may read, anon may not".
do $$
declare
  t text;
begin
  foreach t in array array['products','product_images','product_variants','orders','order_items']
  loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- Additional storefront-owned tables, added after the first execution attempt reported them
-- missing. Columns are taken from the function bodies that use them.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  full_name text,
  phone text,
  created_at timestamptz not null default now()
);

create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  recipient_name text,
  phone text,
  address_line text,
  city text,
  state text,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.shipping_zones (
  id uuid primary key default gen_random_uuid(),
  name text not null default '',
  state text not null default '',
  city text,
  fee_ngn numeric(12,2) not null default 0,
  active boolean not null default true,
  display_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.store_reviews (
  id uuid primary key default gen_random_uuid(),
  slot_number integer not null unique,
  is_placeholder boolean not null default true,
  customer_name text not null default '',
  customer_location text not null default '',
  customer_photo_url text,
  rating integer check (rating between 1 and 5),
  review_text text not null default '',
  verified_purchase boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- Single-row settings table owned by the storefront. `id` is text ('default'), not a
-- uuid: the admin's save function does `insert into store_settings (id) values ('default')`.
-- The field list is the exact set assigned in nextvo_admin_update_store_settings.
create table if not exists public.store_settings (
  id text primary key default 'default',
  owner_name text,
  store_location text,
  whatsapp_number text,
  working_hours text,
  return_policy_summary text,
  return_window_days_min integer,
  return_window_days_max integer,
  ibadan_delivery_fee_ngn numeric(12,2),
  ibadan_cutoff_hour integer,
  ibadan_same_day_note text,
  commitment_fee_ibadan_ngn numeric(12,2),
  commitment_fee_outside_ngn numeric(12,2),
  outside_ibadan_delivery_note text,
  first_orders_promo_enabled boolean,
  first_orders_promo_limit integer,
  first_orders_gift_label text,
  first_orders_free_ibadan_delivery boolean,
  pod_enabled boolean,
  pod_coverage text,
  pre_dispatch_video_enabled boolean,
  inspect_before_balance_enabled boolean,
  updated_at timestamptz not null default now()
);

-- Storefront-owned helper the control-centre migration reads. In the real project this
-- counts orders the storefront considers confirmed; the admin only displays it, so a
-- faithful count of non-cancelled orders is enough for these tests.
create or replace function public.get_confirmed_order_count()
returns bigint
language sql
stable
as $$
  select count(*) from public.orders where coalesce(status, '') not in ('cancelled', 'pending');
$$;
