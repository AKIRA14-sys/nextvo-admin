-- Repair the product editor's partial save and the missing audit relation.
--
-- Repository evidence used here:
--   * supabase/admin-setup.sql defines nextvo_product_audit and the original
--     nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) contract.
--   * 20261217100000_nextvo_preorder_foundation.sql defines the actual fulfilment
--     columns and the private pre-order cost columns.
--   * 20261217110000_nextvo_preorder_capture.sql defines the guarded pre-order
--     writer and its nextvo_product_audit inserts.
--
-- The editor previously called the product RPC and then the pre-order RPC as two
-- browser requests. This migration keeps both verified writers, but calls them from
-- one SECURITY DEFINER function. An exception in either call rolls back the whole
-- outer statement, including the product insert/update, images, variants and audit.
--
-- A new editor save carries a browser-generated products.id and
-- p_private.create_if_missing=true. The existing products.id primary key is the
-- idempotency identity: the first attempt inserts that UUID directly, and a retry
-- with the same ID updates that row. No placeholder product, idempotency table or
-- new product column is introduced. Other callers keep the original insert/update
-- behavior unless they explicitly set create_if_missing=true.
--
-- This is a file-only deliverable. It has not been applied to a live Supabase
-- project. Apply the foundation/capture migrations first if they are not present.
-- No down migration is supplied: removing the audit table could destroy history.

begin;

-- Fail before changing anything when a verified dependency is absent. This is
-- deliberately not a fallback to invented tables or columns.
DO $$
BEGIN
  IF to_regclass('public.products') IS NULL
     OR to_regclass('public.nextvo_admin_product_details') IS NULL
     OR to_regclass('public.product_images') IS NULL
     OR to_regclass('public.product_variants') IS NULL THEN
    RAISE EXCEPTION 'The NEXTVO product base schema is missing; install the existing Admin/storefront schema first';
  END IF;
  -- Storefront migration 002 declares this as a single-column UNIQUE constraint.
  -- Do not replace it with a browser-only check or guess at a different schema.
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_catalog = tc.constraint_catalog
     AND kcu.constraint_schema = tc.constraint_schema
     AND kcu.constraint_name = tc.constraint_name
    WHERE tc.table_schema = 'public' AND tc.table_name = 'products'
      AND tc.constraint_type = 'UNIQUE'
    GROUP BY tc.constraint_name
    HAVING count(*) = 1 AND max(kcu.column_name) = 'slug'
  ) THEN
    RAISE EXCEPTION 'The storefront products.slug UNIQUE constraint is missing; apply storefront migration 002 before this repair';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'products'
        AND column_name = any(array['fulfilment_type','preorder_enabled','preorder_delivery_min_days','preorder_delivery_max_days','preorder_message'])) <> 5 THEN
    RAISE EXCEPTION 'The verified pre-order product columns are missing; apply 20261217100000_nextvo_preorder_foundation.sql first';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'nextvo_admin_product_details'
        AND column_name = any(array['preorder_supplier_cost_ngn','preorder_supplier_shipping_cost_ngn'])) <> 2 THEN
    RAISE EXCEPTION 'The verified private pre-order cost columns are missing; apply the pre-order foundation migration first';
  END IF;
  IF to_regprocedure('public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'The existing nextvo_admin_save_product RPC is missing';
  END IF;
  IF to_regprocedure('public.nextvo_admin_save_product_preorder(uuid,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'The existing nextvo_admin_save_product_preorder RPC is missing; apply 20261217110000_nextvo_preorder_capture.sql first';
  END IF;
END;
$$;

-- The bootstrap script contains this exact table definition, but the timestamped
-- migration history did not. Create only that verified shape when it is absent.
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

-- Do not silently adopt an unrelated or differently shaped audit table.
DO $$
BEGIN
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'nextvo_product_audit') <> 11
     OR (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'nextvo_product_audit'
        AND column_name = any(array['id','product_id','changed_by','price_before','price_after','compare_before','compare_after','status_before','status_after','source','changed_at'])) <> 11 THEN
    RAISE EXCEPTION 'public.nextvo_product_audit exists but does not match the verified Admin audit columns; inspect it before applying this migration';
  END IF;
END;
$$;

alter table public.nextvo_product_audit enable row level security;
revoke all on public.nextvo_product_audit from anon, authenticated, public;
grant select on public.nextvo_product_audit to authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='nextvo_product_audit' AND policyname='nextvo admin reads product audit') THEN
    EXECUTE 'CREATE POLICY "nextvo admin reads product audit" ON public.nextvo_product_audit FOR SELECT TO authenticated USING (public.nextvo_is_admin())';
  END IF;
END $$;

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
  v_client_id uuid;
  v_create_if_missing boolean := false;
  v_existing_active boolean;
  v_existing_slug text;
begin
  if not public.nextvo_is_admin() then raise exception 'Administrator access required' using errcode = '42501'; end if;

  -- Only the combined editor create path opts into a client-supplied UUID. The
  -- existing primary key makes a retry an update, not a second insert.
  if p_private ? 'create_if_missing' then
    if jsonb_typeof(p_private -> 'create_if_missing') <> 'boolean' then
      raise exception 'create_if_missing must be a boolean.';
    end if;
    v_create_if_missing := coalesce((p_private ->> 'create_if_missing')::boolean, false);
  end if;
  if v_create_if_missing and nullif(p_product ->> 'id', '') is null then
    raise exception 'A client-generated product ID is required for a new save.';
  end if;

  -- Lock an existing row before validating its public URL. A published product's
  -- slug cannot be changed silently by either the editor or another RPC caller.
  if nullif(p_product ->> 'id', '') is not null then
    v_client_id := (p_product ->> 'id')::uuid;
    -- Serialize retries for the same existing primary key. Without this lock two
    -- concurrent first attempts could both pass the existence check before one
    -- wins the unique index; the loser would report a conflict instead of retrying
    -- as an update. The lock is transaction-scoped and needs no idempotency table.
    perform pg_advisory_xact_lock(hashtext(v_client_id::text)::bigint);
    select active, slug into v_existing_active, v_existing_slug
      from public.products where id = v_client_id for update;
    if found and v_existing_active is true
       and nullif(trim(p_product ->> 'slug'), '') is distinct from v_existing_slug then
      raise exception 'Published product slug cannot be changed; restore the existing URL slug.'
        using errcode = 'P0001';
    end if;
  end if;
  if v_status not in ('draft','published','unpublished','unavailable') then raise exception 'Invalid publishing state'; end if;
  if nullif(trim(p_product ->> 'name'),'') is null then raise exception 'Product name is required'; end if;
  if nullif(trim(p_product ->> 'slug'),'') is null then raise exception 'Product slug is required'; end if;
  -- Preserve a legacy published URL verbatim, but require the documented shape for
  -- every new or non-published save. This prevents silent truncation or normalization.
  if v_existing_active is not true
     and (length(trim(p_product ->> 'slug')) > 120
          or trim(p_product ->> 'slug') !~ '^[a-z0-9]+(-[a-z0-9]+)*$') then
    raise exception 'Product slug must be 120 characters or fewer and contain only lowercase letters, numbers and single hyphens';
  end if;
  if v_category_id is null then raise exception 'Choose a category'; end if;
  if coalesce((p_product ->> 'price_ngn')::numeric, -1) < 0 then raise exception 'Selling price cannot be negative'; end if;
  if v_stock < 0 then raise exception 'Stock cannot be negative'; end if;
  if nullif(p_private ->> 'local_sourcing_cost_ngn','') is not null and (p_private ->> 'local_sourcing_cost_ngn')::numeric < 0 then raise exception 'Local sourcing cost cannot be negative'; end if;
  if jsonb_typeof(coalesce(p_private -> 'source_data','{}'::jsonb)) <> 'object' then raise exception 'Original supplier source data must be an object'; end if;
  if jsonb_typeof(coalesce(p_private -> 'source_image_urls','[]'::jsonb)) <> 'array' then raise exception 'Image source metadata must be an array'; end if;

  if nullif(p_product ->> 'id','') is null
     or (v_create_if_missing and not exists (select 1 from public.products where id = v_client_id)) then
    insert into public.products (id, category_id, subcategory_id, slug, name, description, brand, price_ngn, compare_at_price_ngn, currency_code, image_url, stock_quantity, featured, is_new_arrival, active, attributes, search_terms)
    values (
      coalesce(v_client_id, gen_random_uuid()), v_category_id, nullif(p_product ->> 'subcategory_id','')::uuid, trim(p_product ->> 'slug'), trim(p_product ->> 'name'), coalesce(p_product ->> 'description',''), nullif(trim(p_product ->> 'brand'),''), (p_product ->> 'price_ngn')::numeric,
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

alter function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) owner to postgres;
revoke all on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) to authenticated;

-- Re-assert only the owner privileges required by the verified function body. These
-- are the same catalogue privileges established by the earlier variant repair; no
-- browser role receives table write access.
do $$
declare
  v_owner name;
begin
  if exists (select 1 from pg_roles where rolname = 'postgres') then
    grant select, insert, update on public.products to postgres;
    grant select, insert, delete on public.product_images to postgres;
    grant select, insert, update, delete on public.product_variants to postgres;
    grant select, insert, update on public.nextvo_admin_product_details to postgres;
    grant select, insert on public.nextvo_inventory_history to postgres;
    grant select, insert on public.nextvo_product_audit to postgres;
  end if;

  select pg_get_userbyid(proowner) into v_owner
  from pg_proc
  where oid = 'public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb)'::regprocedure;
  if v_owner is null then
    raise exception 'nextvo_admin_save_product was not created';
  end if;
  if not has_table_privilege(v_owner, 'public.products', 'INSERT')
     or not has_table_privilege(v_owner, 'public.products', 'UPDATE')
     or not has_table_privilege(v_owner, 'public.product_images', 'DELETE')
     or not has_table_privilege(v_owner, 'public.product_images', 'INSERT')
     or not has_table_privilege(v_owner, 'public.product_variants', 'INSERT')
     or not has_table_privilege(v_owner, 'public.product_variants', 'UPDATE')
     or not has_table_privilege(v_owner, 'public.nextvo_admin_product_details', 'INSERT')
     or not has_table_privilege(v_owner, 'public.nextvo_admin_product_details', 'UPDATE')
     or not has_table_privilege(v_owner, 'public.nextvo_inventory_history', 'INSERT')
     or not has_table_privilege(v_owner, 'public.nextvo_product_audit', 'INSERT') then
    raise exception 'Definer % cannot write every table required by the atomic product save; apply this migration as the project owner or grant the existing catalogue privileges.', v_owner;
  end if;
end $$;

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

  -- An in-stock product must not retain active pre-order copy or private costs.
  -- The columns are NOT NULL, so use the verified foundation defaults rather than
  -- inventing null values. Existing order-item snapshots are not touched here.
  if v_mode = 'in_stock' then
    v_enabled := false;
    v_min := 14;
    v_max := 25;
    v_message := '';
    v_cost := null;
    v_shipping := null;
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

-- The combined wrapper is definer too. Keep the pre-order writer on the same
-- verified owner as the base save function; its table privileges were granted
-- above and are checked again below.
alter function public.nextvo_admin_save_product_preorder(uuid, jsonb) owner to postgres;

revoke all on function public.nextvo_admin_save_product_preorder(uuid, jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product_preorder(uuid, jsonb) to authenticated;

-- One transactional entry point for the editor. The existing RPCs remain available
-- to their current callers; this wrapper adds no second product or pre-order system.
create or replace function public.nextvo_admin_save_product_with_preorder(
  p_product jsonb,
  p_private jsonb,
  p_images jsonb default '[]'::jsonb,
  p_variants jsonb default '[]'::jsonb,
  p_preorder jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id uuid;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_preorder is not null and jsonb_typeof(p_preorder) <> 'object' then
    raise exception 'Pre-order configuration must be an object.';
  end if;

  -- There is deliberately no exception handler here. If the pre-order writer fails,
  -- the product/images/variants/audit writes from the first call roll back too.
  v_id := public.nextvo_admin_save_product(p_product, p_private, p_images, p_variants);
  if p_preorder is not null and p_preorder <> '{}'::jsonb then
    perform public.nextvo_admin_save_product_preorder(v_id, p_preorder);
  end if;
  return v_id;
end;
$$;

alter function public.nextvo_admin_save_product_with_preorder(jsonb,jsonb,jsonb,jsonb,jsonb) owner to postgres;
revoke all on function public.nextvo_admin_save_product_with_preorder(jsonb,jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product_with_preorder(jsonb,jsonb,jsonb,jsonb,jsonb) to authenticated;

-- A wrapper can be executable while its nested definer writer still fails at
-- runtime. Verify the actual preorder writer owner and every table it touches.
do $$
declare
  v_owner name;
begin
  select pg_get_userbyid(proowner) into v_owner
  from pg_proc
  where oid = 'public.nextvo_admin_save_product_preorder(uuid,jsonb)'::regprocedure;
  if v_owner is null then
    raise exception 'nextvo_admin_save_product_preorder was not created';
  end if;
  if not has_table_privilege(v_owner, 'public.products', 'SELECT')
     or not has_table_privilege(v_owner, 'public.products', 'UPDATE')
     or not has_table_privilege(v_owner, 'public.nextvo_admin_product_details', 'INSERT')
     or not has_table_privilege(v_owner, 'public.nextvo_admin_product_details', 'UPDATE')
     or not has_table_privilege(v_owner, 'public.nextvo_product_audit', 'INSERT') then
    raise exception 'Definer % cannot read and write every table required by the pre-order save; apply this migration as the project owner or grant the existing catalogue privileges.', v_owner;
  end if;
end $$;

commit;
