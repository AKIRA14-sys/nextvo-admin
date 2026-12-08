-- NEXTVO Admin extension for the EXISTING storefront Supabase project.
-- Review before applying. This never creates a second database or a service-role browser key.
-- Administrator membership is read only from auth.users.app_metadata, which customers cannot edit.
-- Existing installations should apply supabase/migrations/20261114125700_nextvo_private_product_source_metadata.sql
-- before using the updated product editor. This file remains the full setup/bootstrap equivalent;
-- live schema/RLS compatibility has not been verified for any target project.

begin;

create or replace function public.nextvo_is_admin()
returns boolean
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  select
    coalesce(auth.jwt() -> 'app_metadata' ->> 'is_admin', 'false') = 'true'
    or coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') in
      ('admin', 'super_admin')
    or coalesce(auth.jwt() -> 'app_metadata' ->> 'admin_role', '') in
      ('admin', 'super_admin');
$$;
revoke all on function public.nextvo_is_admin() from public, anon;
grant execute on function public.nextvo_is_admin() to authenticated;

create table if not exists public.nextvo_admin_product_details (
  product_id uuid primary key references public.products(id) on delete cascade,
  short_description text not null default '',
  supplier_name text not null default '',
  supplier_product_url text not null default '',
  supplier_price numeric(12,2) check (supplier_price is null or supplier_price >= 0),
  supplier_currency text not null default 'NGN',
  local_sourcing_cost_ngn numeric(12,2) check (local_sourcing_cost_ngn is null or local_sourcing_cost_ngn >= 0),
  source_data jsonb not null default '{}'::jsonb check (jsonb_typeof(source_data) = 'object'),
  source_image_urls jsonb not null default '[]'::jsonb check (jsonb_typeof(source_image_urls) = 'array'),
  status text not null default 'draft' check (status in ('draft','published','unpublished','unavailable')),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.nextvo_admin_product_details
  add column if not exists source_image_urls jsonb not null default '[]'::jsonb;
alter table public.nextvo_admin_product_details
  add column if not exists local_sourcing_cost_ngn numeric(12,2) check (local_sourcing_cost_ngn is null or local_sourcing_cost_ngn >= 0);
alter table public.nextvo_admin_product_details
  add column if not exists source_data jsonb not null default '{}'::jsonb check (jsonb_typeof(source_data) = 'object');

create table if not exists public.nextvo_inventory_history (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  previous_quantity integer not null,
  change_quantity integer not null,
  new_quantity integer not null,
  reason text not null,
  adjusted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.nextvo_inventory_history add column if not exists variant_id uuid references public.product_variants(id) on delete set null;
create index if not exists nextvo_inventory_history_product_created_idx on public.nextvo_inventory_history(product_id, created_at desc);

create table if not exists public.nextvo_import_history (
  id uuid primary key default gen_random_uuid(),
  source_url text not null,
  supplier_host text not null,
  status text not null check (status in ('retrieved','failed','saved')),
  imported_title text not null default '',
  error_summary text not null default '',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists nextvo_import_history_created_idx on public.nextvo_import_history(created_at desc);

-- Per-admin database-backed throttling for metadata and image imports. This is enforced
-- atomically across app instances and is required before the importer endpoints are enabled.
create table if not exists public.nextvo_import_rate_limits (
  admin_id uuid primary key references auth.users(id) on delete cascade,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count > 0)
);

create or replace function public.nextvo_consume_import_rate_limit(p_window_seconds integer, p_max_requests integer)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_count integer;
begin
  if not public.nextvo_is_admin() or auth.uid() is null then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_window_seconds is distinct from 60 or p_max_requests is distinct from 10 then
    raise exception 'Importer rate limit is fixed at 10 requests per minute';
  end if;

  insert into public.nextvo_import_rate_limits as limits(admin_id, window_started_at, request_count)
  values (auth.uid(), v_now, 1)
  on conflict (admin_id) do update set
    window_started_at = case
      when limits.window_started_at <= v_now - make_interval(secs => p_window_seconds) then v_now
      else limits.window_started_at
    end,
    request_count = case
      when limits.window_started_at <= v_now - make_interval(secs => p_window_seconds) then 1
      else limits.request_count + 1
    end
  returning request_count into v_count;
  return v_count <= p_max_requests;
end;
$$;
revoke all on function public.nextvo_consume_import_rate_limit(integer,integer) from public, anon;
grant execute on function public.nextvo_consume_import_rate_limit(integer,integer) to authenticated;

create table if not exists public.nextvo_store_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
create table if not exists public.nextvo_verified_payments (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  payment_reference text not null,
  order_id uuid not null references public.orders(id) on delete restrict,
  amount numeric(12,2) not null check (amount >= 0),
  currency_code text not null default 'NGN',
  payment_method text not null default 'Not recorded',
  status text not null check (status in ('pending','verified','failed','refunded')),
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  unique(provider,payment_reference),
  check ((status = 'verified') = (verified_at is not null))
);
create index if not exists nextvo_verified_payments_order_idx on public.nextvo_verified_payments(order_id,created_at desc);
create index if not exists nextvo_verified_payments_verified_idx on public.nextvo_verified_payments(verified_at desc) where status='verified';

alter table public.nextvo_admin_product_details enable row level security;
alter table public.nextvo_inventory_history enable row level security;
alter table public.nextvo_import_history enable row level security;
alter table public.nextvo_import_rate_limits enable row level security;
alter table public.nextvo_store_settings enable row level security;
alter table public.nextvo_verified_payments enable row level security;

-- Private Admin tables: same principle as the catalogue tables below. Grant only the
-- operations the Admin flows use. Inventory/import history are append-only audit
-- records, and no Admin screen deletes private product details or settings.
revoke all on public.nextvo_admin_product_details, public.nextvo_inventory_history,
  public.nextvo_import_history, public.nextvo_store_settings from anon, authenticated;
grant select, insert, update on public.nextvo_admin_product_details to authenticated;
grant select, insert on public.nextvo_inventory_history to authenticated;
grant select, insert, update on public.nextvo_import_history to authenticated;
grant select, insert, update on public.nextvo_store_settings to authenticated;
revoke all on public.nextvo_verified_payments from anon, authenticated;
grant select on public.nextvo_verified_payments to authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_verified_payments' AND policyname='nextvo admin reads verified payments') THEN
    EXECUTE 'CREATE POLICY "nextvo admin reads verified payments" ON public.nextvo_verified_payments FOR SELECT TO authenticated USING (public.nextvo_is_admin())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_admin_product_details' AND policyname='nextvo admin manages private product details') THEN
    EXECUTE 'CREATE POLICY "nextvo admin manages private product details" ON public.nextvo_admin_product_details FOR ALL TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_inventory_history' AND policyname='nextvo admin manages stock history') THEN
    EXECUTE 'CREATE POLICY "nextvo admin manages stock history" ON public.nextvo_inventory_history FOR ALL TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_import_history' AND policyname='nextvo admin manages import history') THEN
    EXECUTE 'CREATE POLICY "nextvo admin manages import history" ON public.nextvo_import_history FOR ALL TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_import_rate_limits' AND policyname='nextvo admin manages importer rate limits') THEN
    EXECUTE 'CREATE POLICY "nextvo admin manages importer rate limits" ON public.nextvo_import_rate_limits FOR ALL TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_store_settings' AND policyname='nextvo admin manages store settings') THEN
    EXECUTE 'CREATE POLICY "nextvo admin manages store settings" ON public.nextvo_store_settings FOR ALL TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())';
  END IF;
END $$;

-- Only authenticated users carrying a trusted app_metadata role can write catalogue data.
-- Public/anon reads continue to be governed by the storefront's existing active-only policies.
--
-- The previous version granted INSERT/UPDATE/DELETE on every catalogue table to every
-- authenticated user and relied on RLS alone. Permissive policies are OR-combined, so a
-- single pre-existing broad policy would have re-opened direct writes for customers.
-- These grants now narrow the table privileges themselves:
--   * SELECT for reads;
--   * INSERT/UPDATE on the columns the Admin actually writes;
--   * no DELETE on catalogue tables (the Admin surface never deletes from them).
DO $$
DECLARE
  spec record;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('products',         'category_id, subcategory_id, slug, name, description, brand, price_ngn, compare_at_price_ngn, currency_code, image_url, stock_quantity, featured, is_new_arrival, active, attributes, search_terms'),
      ('categories',       'slug, name, description, image_url, display_order, active'),
      ('subcategories',    'category_id, slug, name, display_order, active'),
      ('product_images',   'product_id, image_url, alt_text, sort_order'),
      ('product_variants', 'product_id, sku, label, options, price_ngn, stock_quantity, active, updated_at')
    ) AS v(tbl, writable_columns)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', spec.tbl);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON public.%I FROM authenticated', spec.tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', spec.tbl);
    EXECUTE format('GRANT INSERT (%s) ON public.%I TO authenticated', spec.writable_columns, spec.tbl);
    EXECUTE format('GRANT UPDATE (%s) ON public.%I TO authenticated', spec.writable_columns, spec.tbl);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=spec.tbl AND policyname='nextvo admin manages ' || spec.tbl) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())', 'nextvo admin manages ' || spec.tbl, spec.tbl);
    END IF;
  END LOOP;
END $$;

-- Keep existing public-read behavior and add a trusted-Admin write path. Review any broader policies first.
DO $$ BEGIN
  IF to_regclass('storage.objects') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='nextvo admins upload product images') THEN
      EXECUTE 'CREATE POLICY "nextvo admins upload product images" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = ''product-images'' AND public.nextvo_is_admin())';
    END IF;
    -- Deletion only enables cleanup of temporary uploads after a failed atomic catalogue save.
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='nextvo admins delete product images') THEN
      EXECUTE 'CREATE POLICY "nextvo admins delete product images" ON storage.objects FOR DELETE TO authenticated USING (bucket_id = ''product-images'' AND public.nextvo_is_admin())';
    END IF;
  END IF;
END $$;

-- Give verified admins read-only access to customer records and order items. Order fulfilment
-- status can be updated; the payment_status column is never changed by this app.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['profiles','customer_addresses','orders','order_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t AND policyname='nextvo admin reads ' || t) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.nextvo_is_admin())', 'nextvo admin reads ' || t, t);
    END IF;
  END LOOP;
END $$;
REVOKE UPDATE ON public.orders FROM authenticated;
GRANT UPDATE (status) ON public.orders TO authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='orders' AND policyname='nextvo admin updates fulfilment status') THEN
    EXECUTE 'CREATE POLICY "nextvo admin updates fulfilment status" ON public.orders FOR UPDATE TO authenticated USING (public.nextvo_is_admin()) WITH CHECK (public.nextvo_is_admin())';
  END IF;
END $$;

-- Atomic catalogue save. Internal supplier cost/URL is stored separately from the public products row.
-- security definer because it replaces product_images rows (DELETE is not granted to
-- authenticated). It is safe: it checks nextvo_is_admin() first and pins search_path.
create or replace function public.nextvo_admin_save_product(
  p_product jsonb,
  p_private jsonb,
  p_images jsonb default '[]'::jsonb,
  p_variants jsonb default '[]'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id uuid;
  v_status text := coalesce(p_private ->> 'status', 'draft');
  v_category_id uuid := nullif(p_product ->> 'category_id','')::uuid;
  v_stock integer := coalesce(nullif(p_product ->> 'stock_quantity','')::integer, 0);
  v_image jsonb;
  v_variant jsonb;
  v_variant_id uuid;
  v_old_stock integer := 0;
  v_old_variant_stock integer := 0;
  v_price numeric := nullif(p_product ->> 'price_ngn','')::numeric;
  v_compare numeric := nullif(p_product ->> 'compare_at_price_ngn','')::numeric;
  v_old_price numeric;
  v_old_compare numeric;
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if v_status not in ('draft','published','unpublished','unavailable') then raise exception 'Invalid publishing state'; end if;
  if nullif(trim(p_product ->> 'name'),'') is null then raise exception 'Product name is required'; end if;
  if nullif(trim(p_product ->> 'slug'),'') is null then raise exception 'Product slug is required'; end if;
  if v_category_id is null then raise exception 'Choose a category'; end if;
  if coalesce((p_product ->> 'price_ngn')::numeric, -1) < 0 then raise exception 'Selling price cannot be negative'; end if;
  if v_stock < 0 then raise exception 'Stock cannot be negative'; end if;
  if nullif(p_private ->> 'local_sourcing_cost_ngn','') is not null and (p_private ->> 'local_sourcing_cost_ngn')::numeric < 0 then raise exception 'Local sourcing cost cannot be negative'; end if;
  if jsonb_typeof(coalesce(p_private -> 'source_data','{}'::jsonb)) <> 'object' then raise exception 'Original supplier source data must be an object'; end if;
  if jsonb_typeof(coalesce(p_private -> 'source_image_urls','[]'::jsonb)) <> 'array' then raise exception 'Image source metadata must be an array'; end if;

  if nullif(p_product ->> 'id','') is null then
    insert into public.products (category_id, subcategory_id, slug, name, description, brand, price_ngn, compare_at_price_ngn, currency_code, image_url, stock_quantity, featured, is_new_arrival, active, attributes, search_terms)
    values (
      v_category_id, nullif(p_product ->> 'subcategory_id','')::uuid, trim(p_product ->> 'slug'), trim(p_product ->> 'name'), coalesce(p_product ->> 'description',''), nullif(trim(p_product ->> 'brand'),''), (p_product ->> 'price_ngn')::numeric,
      nullif(p_product ->> 'compare_at_price_ngn','')::numeric, coalesce(nullif(p_product ->> 'currency_code',''),'NGN'), nullif(p_product ->> 'image_url',''), v_stock,
      coalesce((p_product ->> 'featured')::boolean,false), coalesce((p_product ->> 'is_new_arrival')::boolean,false), v_status = 'published', coalesce(p_product -> 'attributes','{}'::jsonb), coalesce(array(select jsonb_array_elements_text(coalesce(p_product -> 'search_terms','[]'::jsonb))), '{}'::text[])
    ) returning id into v_id;
  else
    v_id := (p_product ->> 'id')::uuid;
    select stock_quantity, price_ngn, compare_at_price_ngn into v_old_stock, v_old_price, v_old_compare
      from public.products where id=v_id for update;
    if not found then raise exception 'Product not found'; end if;
    update public.products set
      category_id = v_category_id,
      subcategory_id = nullif(p_product ->> 'subcategory_id','')::uuid,
      slug = trim(p_product ->> 'slug'), name = trim(p_product ->> 'name'), description = coalesce(p_product ->> 'description',''), brand = nullif(trim(p_product ->> 'brand'),''),
      price_ngn = (p_product ->> 'price_ngn')::numeric, compare_at_price_ngn = nullif(p_product ->> 'compare_at_price_ngn','')::numeric,
      currency_code = coalesce(nullif(p_product ->> 'currency_code',''),'NGN'), image_url = nullif(p_product ->> 'image_url',''), stock_quantity = v_stock,
      featured = coalesce((p_product ->> 'featured')::boolean,false), is_new_arrival = coalesce((p_product ->> 'is_new_arrival')::boolean,false), active = v_status = 'published',
      attributes = coalesce(p_product -> 'attributes','{}'::jsonb), search_terms = coalesce(array(select jsonb_array_elements_text(coalesce(p_product -> 'search_terms','[]'::jsonb))), '{}'::text[])
    where id = v_id;
  end if;

  if v_stock <> coalesce(v_old_stock,0) then
    insert into public.nextvo_inventory_history(product_id,previous_quantity,change_quantity,new_quantity,reason,adjusted_by)
    values(v_id,coalesce(v_old_stock,0),v_stock-coalesce(v_old_stock,0),v_stock,'Stock changed in product editor',auth.uid());
  end if;

  -- Price is the value most worth an audit trail, and editing it used to leave no trace.
  if v_price is distinct from v_old_price or v_compare is distinct from v_old_compare then
    insert into public.nextvo_product_audit(product_id,changed_by,price_before,price_after,compare_before,compare_after,source)
    values(v_id,auth.uid(),v_old_price,v_price,v_old_compare,v_compare,'editor');
  end if;

  insert into public.nextvo_admin_product_details as current_details(product_id,short_description,supplier_name,supplier_product_url,supplier_price,supplier_currency,local_sourcing_cost_ngn,source_data,source_image_urls,status,updated_by,updated_at)
  values (v_id,coalesce(p_private ->> 'short_description',''),coalesce(p_private ->> 'supplier_name',''),coalesce(p_private ->> 'supplier_product_url',''),nullif(p_private ->> 'supplier_price','')::numeric,coalesce(nullif(p_private ->> 'supplier_currency',''),'NGN'),nullif(p_private ->> 'local_sourcing_cost_ngn','')::numeric,coalesce(p_private -> 'source_data','{}'::jsonb),coalesce(p_private -> 'source_image_urls','[]'::jsonb),v_status,auth.uid(),now())
  on conflict(product_id) do update set short_description=excluded.short_description,supplier_name=excluded.supplier_name,supplier_product_url=excluded.supplier_product_url,supplier_price=excluded.supplier_price,supplier_currency=excluded.supplier_currency,local_sourcing_cost_ngn=excluded.local_sourcing_cost_ngn,source_data=coalesce(p_private -> 'source_data',current_details.source_data),source_image_urls=coalesce(p_private -> 'source_image_urls',current_details.source_image_urls),status=excluded.status,updated_by=excluded.updated_by,updated_at=now();

  delete from public.product_images where product_id = v_id;
  for v_image in select value from jsonb_array_elements(coalesce(p_images,'[]'::jsonb)) loop
    if nullif(trim(v_image ->> 'image_url'),'') is not null then
      insert into public.product_images(product_id,image_url,alt_text,sort_order) values (v_id,trim(v_image ->> 'image_url'),coalesce(v_image ->> 'alt_text',trim(p_product ->> 'name')),coalesce((v_image ->> 'sort_order')::integer,0));
    end if;
  end loop;

  -- Preserve existing variant IDs (and any cart references); mark omitted variants inactive.
  update public.product_variants set active = false where product_id = v_id;
  for v_variant in select value from jsonb_array_elements(coalesce(p_variants,'[]'::jsonb)) loop
    v_variant_id := nullif(v_variant ->> 'id','')::uuid;
    if v_variant_id is not null and exists(select 1 from public.product_variants where id=v_variant_id and product_id=v_id) then
      select stock_quantity into v_old_variant_stock from public.product_variants where id=v_variant_id and product_id=v_id for update;
      update public.product_variants set sku=nullif(v_variant ->> 'sku',''), label=coalesce(nullif(v_variant ->> 'label',''),'Option'), options=coalesce(v_variant -> 'options','{}'::jsonb), price_ngn=nullif(v_variant ->> 'price_ngn','')::numeric, stock_quantity=coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0), active=true, updated_at=now() where id=v_variant_id and product_id=v_id;
      if coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0) <> coalesce(v_old_variant_stock,0) then
        insert into public.nextvo_inventory_history(product_id,variant_id,previous_quantity,change_quantity,new_quantity,reason,adjusted_by)
        values(v_id,v_variant_id,coalesce(v_old_variant_stock,0),coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0)-coalesce(v_old_variant_stock,0),coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0),'Variant stock changed in product editor',auth.uid());
      end if;
    else
      insert into public.product_variants(product_id,sku,label,options,price_ngn,stock_quantity,active)
      values(v_id,nullif(v_variant ->> 'sku',''),coalesce(nullif(v_variant ->> 'label',''),'Option'),coalesce(v_variant -> 'options','{}'::jsonb),nullif(v_variant ->> 'price_ngn','')::numeric,coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0),true) returning id into v_variant_id;
      if coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0) > 0 then
        insert into public.nextvo_inventory_history(product_id,variant_id,previous_quantity,change_quantity,new_quantity,reason,adjusted_by)
        values(v_id,v_variant_id,0,coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0),coalesce(nullif(v_variant ->> 'stock_quantity','')::integer,0),'Initial variant stock',auth.uid());
      end if;
    end if;
  end loop;
  return v_id;
end;
$$;
revoke all on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) to authenticated;

-- Replaces direct DELETE on public.products, which is no longer granted. Returns the
-- Storage object paths so the caller can clean up files after the rows are gone.
create or replace function public.nextvo_admin_delete_product(p_product_id uuid)
returns table(storage_path text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_product_id is null then raise exception 'A product id is required'; end if;
  if not exists (select 1 from public.products where id = p_product_id) then
    raise exception 'Product not found';
  end if;

  return query
    select images.image_url
    from public.product_images images
    where images.product_id = p_product_id
    union
    select details.source_image_urls ->> 'card_image_url'
    from public.nextvo_admin_product_details details
    where details.product_id = p_product_id;

  -- Child rows (variants, images, private details, inventory history) cascade.
  delete from public.products where id = p_product_id;
end;
$$;
revoke all on function public.nextvo_admin_delete_product(uuid) from public, anon;
grant execute on function public.nextvo_admin_delete_product(uuid) to authenticated;

create or replace function public.nextvo_admin_set_product_status(p_product_id uuid, p_status text)
returns void
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_status is null or p_status not in ('draft','published','unpublished','unavailable') then raise exception 'Invalid publishing state'; end if;
  update public.products set active = p_status = 'published' where id = p_product_id;
  if not found then raise exception 'Product not found'; end if;
  insert into public.nextvo_admin_product_details(product_id,status,updated_by,updated_at)
  values (p_product_id,p_status,auth.uid(),now())
  on conflict (product_id) do update set status = excluded.status, updated_by = excluded.updated_by, updated_at = now();
end;
$$;
revoke all on function public.nextvo_admin_set_product_status(uuid,text) from public, anon;
grant execute on function public.nextvo_admin_set_product_status(uuid,text) to authenticated;

create or replace function public.nextvo_admin_adjust_stock(p_product_id uuid,p_delta integer,p_reason text)
returns integer
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare v_old integer; v_new integer;
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_delta = 0 or nullif(trim(p_reason),'') is null then raise exception 'A non-zero adjustment and reason are required'; end if;
  select stock_quantity into v_old from public.products where id=p_product_id for update;
  if not found then raise exception 'Product not found'; end if;
  v_new := v_old + p_delta;
  if v_new < 0 then raise exception 'Adjustment cannot make stock negative'; end if;
  update public.products set stock_quantity=v_new where id=p_product_id;
  insert into public.nextvo_inventory_history(product_id,previous_quantity,change_quantity,new_quantity,reason,adjusted_by) values(p_product_id,v_old,p_delta,v_new,trim(p_reason),auth.uid());
  return v_new;
end;
$$;
revoke all on function public.nextvo_admin_adjust_stock(uuid,integer,text) from public, anon;
grant execute on function public.nextvo_admin_adjust_stock(uuid,integer,text) to authenticated;

-- This narrowly scoped definer RPC reads only customer directory fields; never exposes password/hash/token data.
create or replace function public.nextvo_admin_list_customers(p_query text default null,p_limit integer default 30,p_offset integer default 0)
returns table(id uuid,email text,full_name text,phone text,created_at timestamptz)
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return query
    select u.id,u.email,coalesce(p.full_name,''),p.phone,u.created_at
    from auth.users u left join public.profiles p on p.id=u.id
    where coalesce(p_query,'')='' or u.email ilike '%'||p_query||'%' or coalesce(p.full_name,'') ilike '%'||p_query||'%'
    order by u.created_at desc limit least(greatest(coalesce(p_limit,30),1),100) offset greatest(coalesce(p_offset,0),0);
end;
$$;
revoke all on function public.nextvo_admin_list_customers(text,integer,integer) from public, anon;
grant execute on function public.nextvo_admin_list_customers(text,integer,integer) to authenticated;

create or replace function public.nextvo_admin_verified_revenue(p_start timestamptz,p_end timestamptz)
returns numeric
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return coalesce((select sum(amount) from public.nextvo_verified_payments where status='verified' and currency_code='NGN' and verified_at >= p_start and verified_at < p_end),0);
end;
$$;
revoke all on function public.nextvo_admin_verified_revenue(timestamptz,timestamptz) from public, anon;
grant execute on function public.nextvo_admin_verified_revenue(timestamptz,timestamptz) to authenticated;

create or replace function public.nextvo_admin_verified_revenue_by_day(p_start timestamptz,p_end timestamptz)
returns table(revenue_date date,revenue_ngn numeric)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return query select (p.verified_at at time zone 'UTC')::date,sum(p.amount)::numeric
    from public.nextvo_verified_payments p
    where p.status='verified' and p.currency_code='NGN' and p.verified_at >= p_start and p.verified_at < p_end
    group by (p.verified_at at time zone 'UTC')::date order by 1;
end;
$$;
revoke all on function public.nextvo_admin_verified_revenue_by_day(timestamptz,timestamptz) from public, anon;
grant execute on function public.nextvo_admin_verified_revenue_by_day(timestamptz,timestamptz) to authenticated;

-- Analytics answers orders/revenue aggregates in the database. The page used to
-- fetch at most 1000 rows and sum them in the browser, which undercounts real
-- revenue once the ledger passes that page size.
create or replace function public.nextvo_admin_order_totals(p_start timestamptz,p_end timestamptz)
returns table(status text,order_count bigint)
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return query select o.status,count(*)::bigint
    from public.orders o
    where o.created_at >= p_start and o.created_at < p_end
    group by o.status order by 2 desc;
end;
$$;
revoke all on function public.nextvo_admin_order_totals(timestamptz,timestamptz) from public, anon;
grant execute on function public.nextvo_admin_order_totals(timestamptz,timestamptz) to authenticated;

create or replace function public.nextvo_admin_verified_payment_count(p_start timestamptz,p_end timestamptz)
returns bigint
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return (
    select count(*) from public.nextvo_verified_payments p
    where p.status='verified' and p.currency_code='NGN' and p.verified_at >= p_start and p.verified_at < p_end
  );
end;
$$;
revoke all on function public.nextvo_admin_verified_payment_count(timestamptz,timestamptz) from public, anon;
grant execute on function public.nextvo_admin_verified_payment_count(timestamptz,timestamptz) to authenticated;

create or replace function public.nextvo_admin_customer_count()
returns bigint
language plpgsql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  return (select count(*) from auth.users);
end;
$$;
revoke all on function public.nextvo_admin_customer_count() from public, anon;
grant execute on function public.nextvo_admin_customer_count() to authenticated;

-- Realtime is best-effort: enable for the catalogue tables used by the admin and storefront.
DO $$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname='supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY['products','categories','subcategories','product_images','product_variants'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename=t) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I',t);
      END IF;
    END LOOP;
  END IF;
END $$;

-- =====================================================================================
-- Payment webhooks, price/status auditing, CRM notes/nudges, and storefront sync.
-- =====================================================================================
begin;

-- Price and publication changes were unrecoverable: nextvo_inventory_history covers
-- quantity only, so "who changed this price, when, from what" had no answer.
create table if not exists public.nextvo_product_audit (
  id bigint generated always as identity primary key,
  product_id uuid not null,
  changed_by uuid references auth.users(id) on delete set null,
  price_before numeric(12,2),
  price_after numeric(12,2),
  compare_before numeric(12,2),
  compare_after numeric(12,2),
  status_before text,
  status_after text,
  source text not null default 'editor',
  changed_at timestamptz not null default now()
);
create index if not exists nextvo_product_audit_product_idx on public.nextvo_product_audit(product_id, changed_at desc);

-- Outbound WhatsApp delivery log. Rows are written by the server with the
-- service-role key, so there is deliberately no INSERT grant for `authenticated`.
create table if not exists public.nextvo_notification_log (
  id bigint generated always as identity primary key,
  channel text not null default 'whatsapp',
  order_id uuid references public.orders(id) on delete cascade,
  template text not null,
  recipient_masked text not null,
  status text not null check (status in ('sent','failed','skipped')),
  error_summary text,
  created_at timestamptz not null default now()
);
create index if not exists nextvo_notification_log_order_idx on public.nextvo_notification_log(order_id, created_at desc);

-- CRM notes and snooze. Stored on the order row so a customer view can read it with
-- the order it already loads, without a second table and its join cost.
alter table public.orders add column if not exists admin_note text;
alter table public.orders add column if not exists follow_up_at timestamptz;
create index if not exists orders_follow_up_idx on public.orders(follow_up_at) where follow_up_at is not null;

-- Lets a post-payment-total mismatch be corrected without hand-editing Postgres.
alter table public.nextvo_verified_payments add column if not exists admin_note text;

-- Webhook events must be idempotent: providers retry, and a retry must not double-apply.
create table if not exists public.nextvo_payment_events (
  provider text not null,
  event_id text not null,
  event_type text not null,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);

alter table public.nextvo_product_audit enable row level security;
alter table public.nextvo_notification_log enable row level security;
alter table public.nextvo_payment_events enable row level security;

revoke all on public.nextvo_product_audit, public.nextvo_notification_log,
  public.nextvo_payment_events from anon, authenticated;
grant select on public.nextvo_product_audit to authenticated;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_product_audit' AND policyname='nextvo admin reads product audit') THEN
    EXECUTE 'CREATE POLICY "nextvo admin reads product audit" ON public.nextvo_product_audit FOR SELECT TO authenticated USING (public.nextvo_is_admin())';
  END IF;
END $$;

-- Bulk catalogue writes. Each is a single statement so 200 products cost one round
-- trip instead of 200, and each is admin-guarded and definer because catalogue
-- tables no longer grant table-level UPDATE to authenticated.
create or replace function public.nextvo_admin_bulk_price(p_ids uuid[], p_percent numeric, p_round_to integer default 50)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_count integer;
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_percent is null or p_percent = 0 or abs(p_percent) > 90 then raise exception 'Enter a price change between -90%% and 90%%'; end if;
  if coalesce(array_length(p_ids,1),0) = 0 then raise exception 'Select at least one product'; end if;
  if p_round_to is null or p_round_to < 1 then p_round_to := 1; end if;

  -- Mirrors applyPercentChange() in src/lib/margin.ts: round to a tidy step, but keep the
  -- real value when the price is smaller than the step (a 90% cut on a 60 naira item is
  -- 6 naira, not 1 naira).
  insert into public.nextvo_product_audit(product_id,changed_by,price_before,price_after,source)
  select p.id, auth.uid(), p.price_ngn,
         case when round((p.price_ngn * (1 + p_percent / 100)) / p_round_to) * p_round_to = 0
              then greatest(1, round(p.price_ngn * (1 + p_percent / 100)))
              else round((p.price_ngn * (1 + p_percent / 100)) / p_round_to) * p_round_to end,
         'bulk price'
  from public.products p where p.id = any(p_ids);

  update public.products p
  set price_ngn = case when round((p.price_ngn * (1 + p_percent / 100)) / p_round_to) * p_round_to = 0
                       then greatest(1, round(p.price_ngn * (1 + p_percent / 100)))
                       else round((p.price_ngn * (1 + p_percent / 100)) / p_round_to) * p_round_to end
  where p.id = any(p_ids);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.nextvo_admin_bulk_price(uuid[],numeric,integer) from public, anon;
grant execute on function public.nextvo_admin_bulk_price(uuid[],numeric,integer) to authenticated;

create or replace function public.nextvo_admin_bulk_publication(p_ids uuid[], p_status text)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_count integer;
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_status not in ('draft','published','unpublished','unavailable') then raise exception 'Unknown publication status %', p_status; end if;
  if coalesce(array_length(p_ids,1),0) = 0 then raise exception 'Select at least one product'; end if;

  insert into public.nextvo_product_audit(product_id,changed_by,status_before,status_after,source)
  select d.product_id, auth.uid(), d.status, p_status, 'bulk publish'
  from public.nextvo_admin_product_details d where d.product_id = any(p_ids);

  insert into public.nextvo_admin_product_details(product_id,status,updated_by,updated_at)
  select id, p_status, auth.uid(), now() from public.products where id = any(p_ids)
  on conflict(product_id) do update set status=excluded.status,updated_by=excluded.updated_by,updated_at=now();
  get diagnostics v_count = row_count;

  update public.products set active = (p_status = 'published') where id = any(p_ids);
  return v_count;
end;
$$;
revoke all on function public.nextvo_admin_bulk_publication(uuid[],text) from public, anon;
grant execute on function public.nextvo_admin_bulk_publication(uuid[],text) to authenticated;

-- Bulk stock SET (not a delta): the existing adjust RPC is per-product and relative.
create or replace function public.nextvo_admin_bulk_stock(p_ids uuid[], p_quantity integer)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_product record; v_count integer := 0;
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_quantity is null or p_quantity < 0 then raise exception 'Enter a stock quantity of zero or more'; end if;
  if coalesce(array_length(p_ids,1),0) = 0 then raise exception 'Select at least one product'; end if;

  for v_product in select id, stock_quantity from public.products where id = any(p_ids) for update loop
    exit when v_count >= 500;
    if v_product.stock_quantity <> p_quantity then
      update public.products set stock_quantity = p_quantity where id = v_product.id;
      insert into public.nextvo_inventory_history(product_id,previous_quantity,change_quantity,new_quantity,reason,adjusted_by)
      values(v_product.id, v_product.stock_quantity, p_quantity - v_product.stock_quantity, p_quantity, 'Bulk stock set', auth.uid());
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;
revoke all on function public.nextvo_admin_bulk_stock(uuid[],integer) from public, anon;
grant execute on function public.nextvo_admin_bulk_stock(uuid[],integer) to authenticated;

-- Margin watch. The supplier price is in the private table and often in a foreign
-- currency; the caller passes its own FX rates, because no live rates are fetched.
create or replace function public.nextvo_admin_margin_watch(p_target numeric, p_rates jsonb, p_limit integer default 50)
returns table(
  product_id uuid, name text, price_ngn numeric, supplier_price numeric, supplier_currency text,
  landed_cost_ngn numeric, margin_percent numeric, last_change timestamptz
)
language sql
security definer
set search_path = pg_catalog, public
as $$
  with costs as (
    select d.product_id,
           d.supplier_price, d.supplier_currency,
           case
             when d.supplier_price is null then null
             when upper(d.supplier_currency) = 'NGN' or coalesce(d.supplier_price,0) = 0 then null
             else d.supplier_price * coalesce(nullif(p_rates ->> upper(d.supplier_currency),'')::numeric, 0)
           end as rate_ngn
    from public.nextvo_admin_product_details d
  )
  select p.id, p.name, p.price_ngn,
         c.supplier_price, c.supplier_currency,
         coalesce(c.rate_ngn, c.supplier_price, 0) as landed_cost_ngn,
         case when p.price_ngn > 0 and coalesce(c.rate_ngn, c.supplier_price, 0) > 0
              then ((p.price_ngn - coalesce(c.rate_ngn, c.supplier_price, 0)) / p.price_ngn) * 100
              else null end as margin_percent,
         (select max(a.changed_at) from public.nextvo_product_audit a where a.product_id = p.id) as last_change
  from public.products p join costs c on c.product_id = p.id
  where public.nextvo_is_admin()
    and c.supplier_price is not null
    and p.price_ngn > 0
  order by margin_percent asc nulls last
  limit least(greatest(coalesce(p_limit,50),1),200);
$$;
revoke all on function public.nextvo_admin_margin_watch(numeric,jsonb,integer) from public, anon;
grant execute on function public.nextvo_admin_margin_watch(numeric,jsonb,integer) to authenticated;

-- One call for the WhatsApp nudge: contact details, items and the paid state together,
-- so the server does not need several round trips to compose a message.
create or replace function public.nextvo_admin_order_for_notification(p_order_id uuid)
returns jsonb
language sql
security definer
set search_path = pg_catalog, public
as $$
  select case when public.nextvo_is_admin() then jsonb_build_object(
    'id', o.id, 'tracking_code', o.tracking_code, 'status', o.status,
    'customer_name', o.customer_name, 'customer_phone', o.customer_phone,
    'total_amount_ngn', o.total_amount_ngn,
    'items', coalesce((select jsonb_agg(jsonb_build_object('name',i.product_name,'quantity',i.quantity,'total',i.line_total_ngn)) from public.order_items i where i.order_id=o.id),'[]'::jsonb),
    'payment_verified', exists(select 1 from public.nextvo_verified_payments v where v.order_id=o.id and v.status='verified')
  ) else null end
  from public.orders o where o.id = p_order_id;
$$;
revoke all on function public.nextvo_admin_order_for_notification(uuid) from public, anon;
grant execute on function public.nextvo_admin_order_for_notification(uuid) to authenticated;

commit;

-- Provision the first admin in Supabase Dashboard → Authentication → Users → select the user →
-- app_metadata: {"role":"super_admin"}. Do not set this in raw_user_meta_data or browser code.
