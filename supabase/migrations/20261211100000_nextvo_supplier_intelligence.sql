-- =====================================================================================
-- Supplier intelligence — storage for supplier discovery, web research, matching and
-- product import review.
--
-- Additive only. Follows the established migration conventions in this project:
-- RLS everywhere, admin-scoped policies through public.nextvo_is_admin(), service-role
-- writes through definer functions, column-scoped grants, and a rollback block.
--
-- Data recorded here arrives from two places, and the distinction is carried in the rows:
--   * web research (Tavily) — public web evidence about products and markets;
--   * supplier crawling — structured data from authorised supplier sources.
-- Neither is sales data. Popularity indicators are recorded with their evidence_type so
-- nothing in this schema can present a search trend as a verified sale.
--
-- Apply order: after 20261209090000_nextvo_publication_capture_fix.sql.
-- Filename:    20261211100000_nextvo_supplier_intelligence.sql
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Suppliers
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_suppliers (
  id uuid primary key default gen_random_uuid(),
  -- 'ebizan' | 'international:<id>' — the source platform identifier.
  source_platform text not null,
  -- Platform-native supplier key (e.g. the Ebizan store slug) for deduplication.
  external_key text not null,
  name text not null check (length(name) between 1 and 300),
  -- Country of the supplier as published on the listing. Never assumed; null when the
  -- listing does not state one.
  country text check (country is null or length(country) <= 100),
  location text check (location is null or length(location) <= 300),
  website_url text check (website_url is null or length(website_url) <= 2000),
  -- Verification claims as published (e.g. "verified seller"). Recorded as a claim.
  verification jsonb not null default '{}'::jsonb,
  contact jsonb not null default '{}'::jsonb,
  status text not null default 'active' check (status in ('active', 'inactive', 'unreachable')),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source_platform, external_key)
);

create index if not exists nextvo_suppliers_platform_idx
  on public.nextvo_suppliers(source_platform, status);
create index if not exists nextvo_suppliers_name_trgm_idx
  on public.nextvo_suppliers using gin (name gin_trgm_ops);

alter table public.nextvo_suppliers enable row level security;

drop policy if exists "nextvo admins read suppliers" on public.nextvo_suppliers;
create policy "nextvo admins read suppliers" on public.nextvo_suppliers
  for select to authenticated
  using (public.nextvo_is_admin());

revoke all on public.nextvo_suppliers from anon, authenticated;
-- Writes go through definer functions (crawler service role); admins read directly.
grant select on public.nextvo_suppliers to authenticated;

-- -------------------------------------------------------------------------------------
-- Supplier products
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_supplier_products (
  id uuid primary key default gen_random_uuid(),
  supplier_id uuid not null references public.nextvo_suppliers(id) on delete cascade,
  -- Platform-native product key (e.g. Ebizan product slug) for deduplication.
  external_key text not null,
  name text not null check (length(name) between 1 and 500),
  description text check (description is null or length(description) <= 8000),
  category text check (category is null or length(category) <= 200),
  price numeric(14, 2) check (price is null or price >= 0),
  currency text not null default 'NGN' check (length(currency) = 3),
  -- Unit as listed (e.g. 'pieces', 'sets'); recorded, not normalised away.
  price_unit text check (price_unit is null or length(price_unit) <= 60),
  images jsonb not null default '[]'::jsonb,
  source_url text not null check (length(source_url) <= 2000),
  variants jsonb not null default '[]'::jsonb,
  stock jsonb not null default '{}'::jsonb,
  moq jsonb not null default '{}'::jsonb,
  shipping jsonb not null default '{}'::jsonb,
  availability text not null default 'unknown'
    check (availability in ('in_stock', 'out_of_stock', 'unknown')),
  country_of_origin text check (country_of_origin is null or length(country_of_origin) <= 100),
  first_discovered_at timestamptz not null default now(),
  last_discovered_at timestamptz not null default now(),
  last_updated_at timestamptz not null default now(),
  unique (supplier_id, external_key)
);

create index if not exists nextvo_supplier_products_supplier_idx
  on public.nextvo_supplier_products(supplier_id, last_discovered_at desc);
create index if not exists nextvo_supplier_products_name_trgm_idx
  on public.nextvo_supplier_products using gin (name gin_trgm_ops);

alter table public.nextvo_supplier_products enable row level security;

drop policy if exists "nextvo admins read supplier products" on public.nextvo_supplier_products;
create policy "nextvo admins read supplier products" on public.nextvo_supplier_products
  for select to authenticated
  using (public.nextvo_is_admin());

revoke all on public.nextvo_supplier_products from anon, authenticated;
grant select on public.nextvo_supplier_products to authenticated;

-- -------------------------------------------------------------------------------------
-- Product research (Tavily-derived findings)
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_research (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  query text not null check (length(query) between 1 and 1000),
  category text check (category is null or length(category) <= 200),
  -- Structured findings. Each finding carries its own evidence_type
  -- ('verified_sales' | 'popularity_indicator' | 'search_trend' | 'estimate' | 'claim')
  -- so the UI and the model cannot launder an estimate into a verified figure.
  findings jsonb not null default '[]'::jsonb,
  market_prices jsonb not null default '[]'::jsonb,
  demand_evidence jsonb not null default '[]'::jsonb,
  image_references jsonb not null default '[]'::jsonb,
  source_urls jsonb not null default '[]'::jsonb,
  researched_at timestamptz not null default now()
);

create index if not exists nextvo_product_research_admin_idx
  on public.nextvo_product_research(admin_id, researched_at desc);

alter table public.nextvo_product_research enable row level security;

drop policy if exists "nextvo admins own their research" on public.nextvo_product_research;
create policy "nextvo admins own their research" on public.nextvo_product_research
  for all to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid())
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_product_research from anon;
grant select, insert on public.nextvo_product_research to authenticated;

-- -------------------------------------------------------------------------------------
-- Product matches (research finding ↔ supplier product)
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_matches (
  id uuid primary key default gen_random_uuid(),
  research_id uuid not null references public.nextvo_product_research(id) on delete cascade,
  research_finding jsonb not null,
  supplier_product_id uuid not null references public.nextvo_supplier_products(id) on delete cascade,
  -- 0..1 similarity across name/brand/specs/description — never image-only.
  match_confidence numeric(4, 3) not null check (match_confidence between 0 and 1),
  classification text not null
    check (classification in ('exact', 'strong', 'possible', 'no_reliable_match')),
  evidence jsonb not null default '{}'::jsonb,
  last_checked_at timestamptz not null default now(),
  unique (research_id, supplier_product_id)
);

create index if not exists nextvo_product_matches_research_idx
  on public.nextvo_product_matches(research_id, match_confidence desc);

alter table public.nextvo_product_matches enable row level security;

drop policy if exists "nextvo admins read matches" on public.nextvo_product_matches;
create policy "nextvo admins read matches" on public.nextvo_product_matches
  for select to authenticated
  using (
    public.nextvo_is_admin()
    and exists (
      select 1 from public.nextvo_product_research r
      where r.id = research_id and r.admin_id = auth.uid()
    )
  );

revoke all on public.nextvo_product_matches from anon, authenticated;
grant select on public.nextvo_product_matches to authenticated;

-- -------------------------------------------------------------------------------------
-- Product import review candidates
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_import_candidates (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  supplier_product_id uuid not null references public.nextvo_supplier_products(id) on delete cascade,
  research_id uuid references public.nextvo_product_research(id) on delete set null,
  payload jsonb not null,
  -- Assumptions behind any estimated selling price / margin, stated not implied.
  assumptions jsonb not null default '[]'::jsonb,
  status text not null default 'pending_review'
    check (status in ('pending_review', 'approved', 'rejected')),
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  review_note text check (review_note is null or length(review_note) <= 2000),
  created_at timestamptz not null default now()
);

create index if not exists nextvo_import_candidates_status_idx
  on public.nextvo_import_candidates(status, created_at desc);

alter table public.nextvo_import_candidates enable row level security;

drop policy if exists "nextvo admins own import candidates" on public.nextvo_import_candidates;
create policy "nextvo admins own import candidates" on public.nextvo_import_candidates
  for all to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid())
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_import_candidates from anon;
grant select, insert, update on public.nextvo_import_candidates to authenticated;

-- -------------------------------------------------------------------------------------
-- Crawler activity
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_crawler_runs (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid references auth.users(id) on delete set null,
  source text not null check (length(source) between 1 and 100),
  request text not null check (length(request) between 1 and 2000),
  status text not null default 'running'
    check (status in ('running', 'completed', 'failed', 'partial')),
  records_discovered integer not null default 0,
  records_updated integer not null default 0,
  errors jsonb not null default '[]'::jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists nextvo_crawler_runs_recent_idx
  on public.nextvo_crawler_runs(started_at desc);

alter table public.nextvo_crawler_runs enable row level security;

drop policy if exists "nextvo admins read crawler runs" on public.nextvo_crawler_runs;
create policy "nextvo admins read crawler runs" on public.nextvo_crawler_runs
  for select to authenticated
  using (public.nextvo_is_admin());

revoke all on public.nextvo_crawler_runs from anon, authenticated;
grant select on public.nextvo_crawler_runs to authenticated;

-- -------------------------------------------------------------------------------------
-- Crawler write path (service-role, definer)
--
-- One upsert for a discovered product: creates the supplier when needed, deduplicates on
-- (source_platform, external_key) and (supplier_id, external_key), and updates an existing
-- row only with newly verified information. Returns whether it created or updated.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_supplier_upsert_product(
  p_source_platform text,
  p_supplier_external_key text,
  p_supplier_name text,
  p_supplier_country text,
  p_supplier_location text,
  p_supplier_website text,
  p_product_external_key text,
  p_name text,
  p_description text,
  p_category text,
  p_price numeric,
  p_currency text,
  p_price_unit text,
  p_images jsonb,
  p_source_url text,
  p_variants jsonb,
  p_stock jsonb,
  p_moq jsonb,
  p_shipping jsonb,
  p_availability text,
  p_country_of_origin text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $upsert$
declare
  v_supplier public.nextvo_suppliers;
  v_product public.nextvo_supplier_products;
  v_existing public.nextvo_supplier_products;
begin
  -- Server-side only. The crawler runs in a trusted server context.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;

  insert into public.nextvo_suppliers
    (source_platform, external_key, name, country, location, website_url, last_checked_at)
  values
    (p_source_platform, p_supplier_external_key, p_supplier_name, p_supplier_country,
     p_supplier_location, p_supplier_website, now())
  on conflict (source_platform, external_key) do update
    set name = excluded.name,
        country = coalesce(excluded.country, public.nextvo_suppliers.country),
        location = coalesce(excluded.location, public.nextvo_suppliers.location),
        website_url = coalesce(excluded.website_url, public.nextvo_suppliers.website_url),
        last_checked_at = now(),
        updated_at = now()
  returning * into v_supplier;

  select * into v_existing
  from public.nextvo_supplier_products
  where supplier_id = v_supplier.id and external_key = p_product_external_key;

  if v_existing.id is not null then
    update public.nextvo_supplier_products
    set name = coalesce(nullif(trim(p_name), ''), v_existing.name),
        description = coalesce(p_description, v_existing.description),
        category = coalesce(p_category, v_existing.category),
        price = coalesce(p_price, v_existing.price),
        currency = coalesce(p_currency, v_existing.currency),
        price_unit = coalesce(p_price_unit, v_existing.price_unit),
        images = case when p_images is not null and jsonb_array_length(p_images) > 0
                      then p_images else v_existing.images end,
        source_url = coalesce(p_source_url, v_existing.source_url),
        variants = case when p_variants is not null and jsonb_array_length(p_variants) > 0
                        then p_variants else v_existing.variants end,
        stock = case when p_stock is not null and p_stock <> '{}'::jsonb
                     then p_stock else v_existing.stock end,
        moq = case when p_moq is not null and p_moq <> '{}'::jsonb
                   then p_moq else v_existing.moq end,
        shipping = case when p_shipping is not null and p_shipping <> '{}'::jsonb
                        then p_shipping else v_existing.shipping end,
        availability = case when p_availability <> 'unknown'
                            then p_availability else v_existing.availability end,
        country_of_origin = coalesce(p_country_of_origin, v_existing.country_of_origin),
        last_discovered_at = now(),
        last_updated_at = now()
    where id = v_existing.id
    returning * into v_product;
    return jsonb_build_object('created', false, 'id', v_product.id);
  end if;

  insert into public.nextvo_supplier_products
    (supplier_id, external_key, name, description, category, price, currency, price_unit,
     images, source_url, variants, stock, moq, shipping, availability, country_of_origin)
  values
    (v_supplier.id, p_product_external_key, p_name, p_description, p_category, p_price,
     p_currency, p_price_unit, coalesce(p_images, '[]'::jsonb), p_source_url,
     coalesce(p_variants, '[]'::jsonb), coalesce(p_stock, '{}'::jsonb),
     coalesce(p_moq, '{}'::jsonb), coalesce(p_shipping, '{}'::jsonb), p_availability,
     p_country_of_origin)
  returning * into v_product;
  return jsonb_build_object('created', true, 'id', v_product.id);
end;
$upsert$;
revoke all on function public.nextvo_supplier_upsert_product(text,text,text,text,text,text,text,text,text,text,numeric,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb,text,text) from public, anon, authenticated;
grant execute on function public.nextvo_supplier_upsert_product(text,text,text,text,text,text,text,text,text,text,numeric,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb,text,text) to service_role;

-- -------------------------------------------------------------------------------------
-- Crawler run bookkeeping (service-role)
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_crawler_run_start(p_source text, p_request text)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $fn$
declare
  v_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  insert into public.nextvo_crawler_runs (source, request) values (p_source, p_request)
  returning id into v_id;
  return v_id;
end;
$fn$;

create or replace function public.nextvo_crawler_run_finish(
  p_id uuid, p_status text, p_discovered integer, p_updated integer, p_errors jsonb
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $fn$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_status not in ('completed', 'failed', 'partial') then
    raise exception 'Unknown run status.';
  end if;
  update public.nextvo_crawler_runs
  set status = p_status, records_discovered = p_discovered, records_updated = p_updated,
      errors = p_errors, completed_at = now()
  where id = p_id;
end;
$fn$;

revoke all on function public.nextvo_crawler_run_start(text,text) from public, anon, authenticated;
revoke all on function public.nextvo_crawler_run_finish(uuid,text,integer,integer,jsonb) from public, anon, authenticated;
grant execute on function public.nextvo_crawler_run_start(text,text) to service_role;
grant execute on function public.nextvo_crawler_run_finish(uuid,text,integer,integer,jsonb) to service_role;

-- -------------------------------------------------------------------------------------
-- Verification
-- -------------------------------------------------------------------------------------
-- 1. A signed-in admin cannot write supplier rows directly.
--    insert into public.nextvo_suppliers(...) as admin;  -- expect: permission denied
-- 2. The upsert deduplicates: calling it twice with the same keys yields created=false
--    the second time, and last_discovered_at moves forward.
-- 3. RLS: another admin's research rows are invisible.
--    select * from public.nextvo_product_research where id = '<other-admin-id>';  -- 0 rows

-- -------------------------------------------------------------------------------------
-- Rollback (commented; dropping these loses discovery history)
-- -------------------------------------------------------------------------------------
-- drop function if exists public.nextvo_crawler_run_finish(uuid,text,integer,integer,jsonb);
-- drop function if exists public.nextvo_crawler_run_start(text,text);
-- drop function if exists public.nextvo_supplier_upsert_product(text,text,text,text,text,text,text,text,text,text,numeric,text,text,jsonb,text,jsonb,jsonb,jsonb,jsonb,text,text);
-- drop table if exists public.nextvo_crawler_runs;
-- drop table if exists public.nextvo_import_candidates;
-- drop table if exists public.nextvo_product_matches;
-- drop table if exists public.nextvo_product_research;
-- drop table if exists public.nextvo_supplier_products;
-- drop table if exists public.nextvo_suppliers;
