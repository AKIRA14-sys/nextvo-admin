-- Align the Admin pre-order writer with the Storefront's public contract.
--
-- File-only deliverable: this migration has NOT been applied to Supabase and no SQL
-- was executed while preparing it. Apply the existing pre-order foundation, capture,
-- and product-save transaction migrations first. The RPC names and argument lists are
-- unchanged; the existing combined wrapper calls this replaced writer at runtime.
--
-- Safety model:
--   * fulfilment_type remains the authoritative mode: in_stock | pre_order.
--   * preorder_enabled is only the accepting-new-preorders switch. An in-stock write
--     forces it off; switching an in-stock row into pre-order without an explicit
--     switch starts paused rather than inheriting a stale true value.
--   * Active pre-order windows require integer min >= 1 and max >= min. An explicitly
--     supplied null/blank active window is rejected; only an omitted key preserves it.
--     Dormant in-stock values are preserved without casting replacement input. The
--     check is NOT VALID when legacy rows need review, so applying it never rewrites
--     a product.
--   * Supplier costs remain only on nextvo_admin_product_details. Values are checked
--     against numeric(12,2) precision/range rather than silently rounded. No public
--     column, view, table grant, RLS policy, or Storefront response is changed here.
--
-- No down migration is supplied: restoring the old writer could restore destructive
-- clearing of saved pre-order settings. Review the conditional NOT VALID constraints
-- after any legacy violations have been corrected; do not validate them blindly.

begin;

do $$
begin
  if to_regclass('public.products') is null
     or to_regclass('public.nextvo_admin_product_details') is null then
    raise exception 'The NEXTVO product and private-details tables are required; apply the base schema first';
  end if;
  if to_regprocedure('public.nextvo_admin_save_product_preorder(uuid,jsonb)') is null then
    raise exception 'The existing pre-order writer is missing; apply 20261217110000_nextvo_preorder_capture.sql first';
  end if;
  if to_regprocedure('public.nextvo_admin_save_product_with_preorder(jsonb,jsonb,jsonb,jsonb,jsonb)') is null then
    raise exception 'The existing five-argument combined product save is missing; apply 20261227215457_nextvo_product_save_transaction_repair.sql first';
  end if;
  if (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 'products'
        and column_name in ('fulfilment_type','preorder_enabled','preorder_delivery_min_days','preorder_delivery_max_days','preorder_message')) <> 5 then
    raise exception 'The verified public pre-order columns are missing; apply the foundation migration first';
  end if;
  if (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 'nextvo_admin_product_details'
        and column_name in ('preorder_supplier_cost_ngn','preorder_supplier_shipping_cost_ngn')) <> 2 then
    raise exception 'The verified private pre-order cost columns are missing; apply the foundation migration first';
  end if;
end;
$$;

-- This trigger changes only the accepting switch on an in-stock write. It does not
-- rewrite the mode, estimates, message, costs, stock, price, or publication state.
-- It also makes direct SQL writes obey the same mode/accepting invariant as the RPC.
create or replace function public.nextvo_enforce_preorder_accepting()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.fulfilment_type = 'in_stock' then
    new.preorder_enabled := false;
  end if;
  return new;
end;
$$;

drop trigger if exists nextvo_preorder_accepting_guard_trg on public.products;
create trigger nextvo_preorder_accepting_guard_trg
before insert or update on public.products
for each row execute function public.nextvo_enforce_preorder_accepting();

-- Replace, rather than duplicate, the old window constraint. The active pre-order
-- rule is conditional so an in-stock row can retain dormant legacy values without
-- being silently converted or overwritten. NOT VALID protects existing records.
alter table public.products
  drop constraint if exists products_preorder_window_check;
alter table public.products
  add constraint products_preorder_window_check
  check (
    fulfilment_type = 'in_stock'
    or (preorder_delivery_min_days >= 1 and preorder_delivery_max_days >= preorder_delivery_min_days)
  ) not valid;

-- Defense in depth for the accepting invariant. The trigger normally makes this
-- true on every new write; NOT VALID avoids changing any pre-existing row.
alter table public.products
  drop constraint if exists products_preorder_accepting_check;
alter table public.products
  add constraint products_preorder_accepting_check
  check (fulfilment_type = 'pre_order' or preorder_enabled = false) not valid;

-- Validate immediately only when the existing data already satisfies a rule. If a
-- legacy violation exists, leave the constraint NOT VALID and emit a visible warning;
-- the migration still completes without modifying catalogue records.
do $$
begin
  if not exists (
    select 1 from public.products
    where fulfilment_type = 'pre_order'
      and (preorder_delivery_min_days < 1 or preorder_delivery_max_days < preorder_delivery_min_days)
  ) then
    execute 'alter table public.products validate constraint products_preorder_window_check';
  else
    raise warning 'Legacy pre-order delivery windows need review; products_preorder_window_check remains NOT VALID';
  end if;

  if not exists (
    select 1 from public.products
    where fulfilment_type = 'in_stock' and preorder_enabled = true
  ) then
    execute 'alter table public.products validate constraint products_preorder_accepting_check';
  else
    raise warning 'Legacy in-stock rows have preorder_enabled=true; review them and revalidate products_preorder_accepting_check';
  end if;
end;
$$;

-- Same signature as the existing writer. Omitted JSON keys preserve saved values;
-- explicit null still clears a private cost or message where that is intentional.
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
  v_min_raw text;
  v_max_raw text;
  v_cost_raw text;
  v_shipping_raw text;
  v_min_number numeric;
  v_max_number numeric;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_product_id is null then
    raise exception 'A product is required.';
  end if;
  if p_config is null or jsonb_typeof(p_config) <> 'object' then
    raise exception 'Pre-order configuration must be an object.';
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

  -- Key presence is significant: an explicit null/blank mode is invalid, while an
  -- omitted mode preserves the current one for the accepting-only API.
  v_mode := case
    when p_config ? 'fulfilment_type' then
      nullif(trim(coalesce(p_config ->> 'fulfilment_type', '')), '')
    else coalesce(v_current_mode, 'in_stock')
  end;

  if v_mode is null or v_mode not in ('in_stock', 'pre_order') then
    raise exception 'Fulfilment type must be either in_stock or pre_order.';
  end if;

  if v_mode = 'in_stock' then
    -- In-stock is not a pre-order cleanup operation. Do not even cast dormant
    -- replacement values: malformed legacy input must not prevent preservation.
    -- Only the accepting switch is forced off; saved values remain dormant.
    v_enabled := false;
    v_min := coalesce(v_current_min, 14);
    v_max := coalesce(v_current_max, 25);
    v_message := coalesce(v_current_message, '');
    v_cost := v_current_cost;
    v_shipping := v_current_shipping;
  else
    -- A mode-only transition from in-stock starts paused. An omitted switch on an
    -- already-pre-order row preserves the owner's deliberate pause/resume choice.
    -- A supplied switch must be a JSON boolean, not a coerced string or null.
    v_enabled := case
      when p_config ? 'preorder_enabled' then
        case
          when jsonb_typeof(p_config -> 'preorder_enabled') = 'boolean'
            then (p_config ->> 'preorder_enabled')::boolean
          else null
        end
      when coalesce(v_current_mode, 'in_stock') = 'in_stock' then false
      else coalesce(v_current_enabled, false)
    end;
    if v_enabled is null then
      raise exception 'The pre-order accepting switch must be true or false.';
    end if;

    -- For an active pre-order, present null/blank windows are invalid rather than
    -- omitted keys. Parse through numeric first: casting fractional text directly
    -- to integer must never be relied on as a rounding or validation strategy.
    if p_config ? 'preorder_delivery_min_days' then
      v_min_raw := nullif(trim(p_config ->> 'preorder_delivery_min_days'), '');
      if v_min_raw is null or upper(trim(v_min_raw)) in ('NAN', 'INFINITY', '+INFINITY', '-INFINITY') then
        raise exception 'The minimum delivery days must be a whole integer of at least 1 and no greater than 2147483647.';
      end if;
      v_min_number := v_min_raw::numeric;
      if v_min_number is null
         or v_min_number <> trunc(v_min_number)
         or v_min_number < 1
         or v_min_number > 2147483647 then
        raise exception 'The minimum delivery days must be a whole integer of at least 1 and no greater than 2147483647.';
      end if;
      v_min := v_min_number::integer;
    else
      v_min := coalesce(v_current_min, 14);
    end if;

    if p_config ? 'preorder_delivery_max_days' then
      v_max_raw := nullif(trim(p_config ->> 'preorder_delivery_max_days'), '');
      if v_max_raw is null or upper(trim(v_max_raw)) in ('NAN', 'INFINITY', '+INFINITY', '-INFINITY') then
        raise exception 'The maximum delivery days must be a whole integer greater than or equal to the minimum and no greater than 2147483647.';
      end if;
      v_max_number := v_max_raw::numeric;
      if v_max_number is null
         or v_max_number <> trunc(v_max_number)
         or v_max_number < v_min
         or v_max_number > 2147483647 then
        raise exception 'The maximum delivery days must be a whole integer greater than or equal to the minimum and no greater than 2147483647.';
      end if;
      v_max := v_max_number::integer;
    else
      v_max := coalesce(v_current_max, 25);
    end if;
    if p_config ? 'preorder_message' then
      if jsonb_typeof(p_config -> 'preorder_message') not in ('string', 'null') then
        raise exception 'The pre-order message must be text or null.';
      end if;
      v_message := coalesce(p_config ->> 'preorder_message', '');
    else
      v_message := coalesce(v_current_message, '');
    end if;

    if p_config ? 'preorder_supplier_cost_ngn' then
      v_cost_raw := nullif(trim(p_config ->> 'preorder_supplier_cost_ngn'), '');
      if v_cost_raw is null then
        v_cost := null;
      else
        if upper(trim(v_cost_raw)) in ('NAN', 'INFINITY', '+INFINITY', '-INFINITY') then
          raise exception 'Supplier product cost must be a finite NGN amount.';
        end if;
        v_cost := v_cost_raw::numeric;
      end if;
    else
      v_cost := v_current_cost;
    end if;

    if p_config ? 'preorder_supplier_shipping_cost_ngn' then
      v_shipping_raw := nullif(trim(p_config ->> 'preorder_supplier_shipping_cost_ngn'), '');
      if v_shipping_raw is null then
        v_shipping := null;
      else
        if upper(trim(v_shipping_raw)) in ('NAN', 'INFINITY', '+INFINITY', '-INFINITY') then
          raise exception 'Supplier shipping cost must be a finite NGN amount.';
        end if;
        v_shipping := v_shipping_raw::numeric;
      end if;
    else
      v_shipping := v_current_shipping;
    end if;

    if v_cost is not null and upper(v_cost::text) in ('NAN', 'INFINITY', '+INFINITY', '-INFINITY') then
      raise exception 'Supplier product cost must be a finite NGN amount.';
    end if;
    if v_shipping is not null and upper(v_shipping::text) in ('NAN', 'INFINITY', '+INFINITY', '-INFINITY') then
      raise exception 'Supplier shipping cost must be a finite NGN amount.';
    end if;

    if v_min is null or v_min < 1 then
      raise exception 'The minimum delivery days must be a whole number of at least 1.';
    end if;
    if v_max is null or v_max < v_min then
      raise exception 'The maximum delivery days must be greater than or equal to the minimum (got % to %).', v_min, v_max;
    end if;
    -- numeric(12,2) must not silently round an RPC value.
    if v_cost is not null and v_cost > 9999999999.99 then
      raise exception 'Supplier product cost exceeds the database NGN limit.';
    end if;
    if v_shipping is not null and v_shipping > 9999999999.99 then
      raise exception 'Supplier shipping cost exceeds the database NGN limit.';
    end if;
    if v_cost is not null and v_cost <> trunc(v_cost, 2) then
      raise exception 'Supplier product cost must have at most two decimal places.';
    end if;
    if v_shipping is not null and v_shipping <> trunc(v_shipping, 2) then
      raise exception 'Supplier shipping cost must have at most two decimal places.';
    end if;
    if length(v_message) > 1000 then
      raise exception 'The pre-order message must be 1000 characters or fewer.';
    end if;
  end if;

  if v_cost is not null and v_cost < 0 then
    raise exception 'Supplier product cost cannot be negative.';
  end if;
  if v_shipping is not null and v_shipping < 0 then
    raise exception 'Supplier shipping cost cannot be negative.';
  end if;

  update public.products
     set fulfilment_type = v_mode,
         preorder_enabled = v_enabled,
         preorder_delivery_min_days = v_min,
         preorder_delivery_max_days = v_max,
         preorder_message = v_message,
         updated_at = now()
   where id = p_product_id;

  -- These two values are written only to the protected private-details sidecar.
  insert into public.nextvo_admin_product_details as details
    (product_id, preorder_supplier_cost_ngn, preorder_supplier_shipping_cost_ngn, updated_by, updated_at)
  values
    (p_product_id, v_cost, v_shipping, auth.uid(), now())
  on conflict (product_id) do update
    set preorder_supplier_cost_ngn = excluded.preorder_supplier_cost_ngn,
        preorder_supplier_shipping_cost_ngn = excluded.preorder_supplier_shipping_cost_ngn,
        updated_by = excluded.updated_by,
        updated_at = now();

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

-- create or replace retains the existing owner. Keep the established execute grants;
-- no table privileges or RLS policies are widened by this migration.
revoke all on function public.nextvo_admin_save_product_preorder(uuid, jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product_preorder(uuid, jsonb) to authenticated;

commit;
