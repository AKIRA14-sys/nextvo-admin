-- =====================================================================================
-- Repair: "permission denied for table product_variants" when saving a product.
--
-- The product editor never writes product_variants directly. It calls
-- nextvo_admin_save_product(), which is SECURITY DEFINER, so every statement inside it
-- runs with the privileges of the function's owner rather than the caller's. A 42501 on
-- that table therefore means the executing role could not write it, which leaves three
-- causes:
--
--   1. The function is not a definer function in this database (for example it was
--      re-created from an older script). Then the caller's own column-scoped grant is
--      used. That grant covers INSERT/UPDATE columns but not DELETE, and the routine
--      deactivates variants before inserting them.
--   2. The function's owner lacks table privileges. Supabase's SQL editor can run a
--      migration as a role that is not the table owner, and DEFINER then inherits that
--      weaker role.
--   3. A later script granted or revoked the table inconsistently.
--
-- The repair is written to be correct in all three cases and is safe to re-run:
--
--   * The function is re-created with SECURITY DEFINER pinned to postgres, so the
--     executing role is the object owner regardless of who ran this file.
--   * Explicit table privileges for postgres are re-asserted.
--   * The caller-facing grants are checked rather than assumed.
--
-- It does NOT widen access for shoppers: nothing here grants anything to anon, and the
-- function still refuses any caller that nextvo_is_admin() rejects.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. Make sure the catalogue tables exist where expected. A missing table produces the
--    same PostgREST error text, and is worth failing loudly about instead of guessing.
-- -------------------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.product_variants') IS NULL OR to_regclass('public.products') IS NULL THEN
    RAISE EXCEPTION 'public.products and public.product_variants must exist before this repair runs';
  END IF;
END $$;

-- -------------------------------------------------------------------------------------
-- 2. Re-create the save function with the correct security context.
--
--    The body is intentionally identical to the version in
--    20261114125700_nextvo_private_product_source_metadata.sql. Re-stating it here is
--    what fixes cause 1, and pinning the owner is what fixes cause 2.
-- -------------------------------------------------------------------------------------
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

  if nullif(p_product ->> 'id','') is null then
    insert into public.products (
      category_id, subcategory_id, slug, name, description, brand, price_ngn,
      compare_at_price_ngn, currency_code, image_url, stock_quantity,
      featured, is_new_arrival, active, attributes, search_terms
    ) values (
      v_category_id, nullif(p_product ->> 'subcategory_id','')::uuid, trim(p_product ->> 'slug'), trim(p_product ->> 'name'), coalesce(p_product ->> 'description',''), nullif(trim(p_product ->> 'brand'),''), (p_product ->> 'price_ngn')::numeric,
      nullif(p_product ->> 'compare_at_price_ngn','')::numeric, coalesce(nullif(p_product ->> 'currency_code',''),'NGN'), nullif(p_product ->> 'image_url',''), v_stock,
      coalesce((p_product ->> 'featured')::boolean,false), coalesce((p_product ->> 'is_new_arrival')::boolean,false), v_status = 'published', coalesce(p_product -> 'attributes','{}'::jsonb), coalesce(array(select jsonb_array_elements_text(coalesce(p_product -> 'search_terms','[]'::jsonb))), '{}'::text[])
    ) returning id into v_id;
  else
    v_id := (p_product ->> 'id')::uuid;
    select stock_quantity into v_old_stock from public.products where id=v_id for update;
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

-- Pin the owner. Without this, DEFINER inherits whoever ran the script, which on a
-- hosted project can be a role with fewer table privileges than postgres.
alter function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) owner to postgres;

-- -------------------------------------------------------------------------------------
-- 3. Re-assert the table privileges the function body needs, held by its owner.
--    postgres already owns these tables on a standard Supabase project; this is a no-op
--    there and repairs the unusual case where it does not.
-- -------------------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'postgres') then
    grant select, insert, update, delete on public.product_variants to postgres;
    grant select, insert, update, delete on public.product_images to postgres;
    grant select, insert, update on public.products to postgres;
    grant select, insert, update, delete on public.nextvo_admin_product_details to postgres;
    grant select, insert on public.nextvo_inventory_history to postgres;
  end if;
end $$;

-- -------------------------------------------------------------------------------------
-- 4. Caller-facing grants: the editor must be able to reach the function and read back
--    the values it just wrote.
-- -------------------------------------------------------------------------------------
revoke all on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) to authenticated;

grant select on public.products to authenticated;
grant select on public.product_images to authenticated;
grant select on public.product_variants to authenticated;

-- Column-scoped writes stay available for the paths that write directly (image uploads,
-- variant reads in the editor). DELETE stays withheld: the editor replaces rows through
-- the definer function, never directly.
grant insert (product_id, sku, label, options, price_ngn, stock_quantity, active, updated_at)
  on public.product_variants to authenticated;
grant update (product_id, sku, label, options, price_ngn, stock_quantity, active, updated_at)
  on public.product_variants to authenticated;

-- -------------------------------------------------------------------------------------
-- 5. Prove the repair rather than hoping. A definer function whose owner cannot write
--    the table still fails at runtime, so check that relationship here and fail the
--    transaction instead of leaving the editor broken.
-- -------------------------------------------------------------------------------------
do $$
declare
  v_owner name;
  v_can_insert boolean;
  v_can_update boolean;
  v_can_delete boolean;
begin
  select pg_get_userbyid(proowner) into v_owner
  from pg_proc
  where proname = 'nextvo_admin_save_product'
    and pronamespace = 'public'::regnamespace;

  if v_owner is null then
    raise exception 'nextvo_admin_save_product was not created';
  end if;

  select has_table_privilege(v_owner, 'public.product_variants', 'INSERT'),
         has_table_privilege(v_owner, 'public.product_variants', 'UPDATE'),
         has_table_privilege(v_owner, 'public.product_variants', 'DELETE')
  into v_can_insert, v_can_update, v_can_delete;

  if not (v_can_insert and v_can_update and v_can_delete) then
    raise exception
      'Owner % still cannot write public.product_variants (insert=%, update=%, delete=%). Run this file as the project owner or grant those privileges to %.',
      v_owner, v_can_insert, v_can_update, v_can_delete, v_owner;
  end if;

  raise notice 'nextvo_admin_save_product: owner %, variant write access confirmed', v_owner;
end $$;

commit;

-- =====================================================================================
-- Verification, to run afterwards in the SQL editor. Both rows must read true.
--
--   select has_function_privilege('authenticated',
--            'public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb)', 'execute') as can_call,
--          (select prosecdef from pg_proc
--            where proname = 'nextvo_admin_save_product'
--              and pronamespace = 'public'::regnamespace) as is_definer;
--
-- If the product editor still reports the same permission error afterwards, run:
--
--   select pg_get_userbyid(proowner) as owner, prosecdef as is_definer
--   from pg_proc where proname = 'nextvo_admin_save_product';
--
-- and send the owner name. That identifies which role needs the grant rather than
-- guessing again.
-- =====================================================================================
