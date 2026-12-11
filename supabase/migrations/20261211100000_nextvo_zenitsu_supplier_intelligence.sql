-- =====================================================================================
-- Zenitsu supplier intelligence: suppliers, supplier products, web research, matches,
-- product import review candidates and crawler activity.
--
-- Design notes worth keeping with the schema:
--
-- * Everything here is admin-only. There is no `anon` grant anywhere in this file and
--   every policy checks `nextvo_is_admin()`. Supplier data contains supplier costs, so
--   a customer account must never reach it even through PostgREST.
--
-- * Dedupe is a database constraint, not a code convention. `(source_platform, source_key)`
--   is unique on suppliers and supplier products; `source_key` is a normalised, stable key
--   derived from the source URL (or the platform's own seller id). Two crawls of the same
--   listing therefore produce one row with a refreshed `last_discovered_at`.
--
-- * A supplier product is never a catalogue product. Nothing in this file writes to
--   `products`. Import happens only through the owner's review queue and the existing
--   product editor.
--
-- * Crawler activity is recorded as it runs, including refusals and failures, so "why did
--   nothing come back" has a row rather than a rumour.
--
-- * `nextvo_supplier_sources` holds non-secret configuration only. API keys live in the
--   server environment and are never stored here.
--
-- Reversible: the matching rollback lives in
-- `supabase/migrations/down/20261211100000_nextvo_zenitsu_supplier_intelligence.down.sql`.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- Configurable supplier sources (no secrets)
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_supplier_sources (
  key text primary key,
  label text not null,
  kind text not null check (kind in ('local', 'international')),
  base_url text,
  access_mode text not null default 'public-html'
    check (access_mode in ('public-html', 'api', 'permitted-html')),
  enabled boolean not null default true,
  /* Field mapping and other non-secret options for API sources. */
  config jsonb not null default '{}'::jsonb,
  last_status text,
  last_checked_at timestamptz,
  updated_at timestamptz not null default now()
);

-- The two sources this build ships with. `on conflict` keeps the seed idempotent so a
-- re-run of the migration never overwrites an owner's configuration.
insert into public.nextvo_supplier_sources (key, label, kind, base_url, access_mode, enabled)
values
  ('ebizan', 'Ebizan Marketplace (Nigeria)', 'local', 'https://www.ebizan.com', 'public-html', true),
  ('international', 'International wholesale source', 'international', null, 'api', false)
on conflict (key) do nothing;

-- -------------------------------------------------------------------------------------
-- Suppliers
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_suppliers (
  id uuid primary key default gen_random_uuid(),
  source_platform text not null,
  /* Stable per-platform key: platform seller id when known, else the normalised seller URL. */
  source_key text not null,
  name text not null,
  country text,
  location text,
  website text,
  verification text,
  /* Publicly available contact details only (e.g. a published WhatsApp number or e-mail). */
  contact jsonb not null default '{}'::jsonb,
  status text not null default 'active' check (status in ('active', 'inactive', 'unknown')),
  source_url text,
  first_seen_at timestamptz not null default now(),
  last_checked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (source_platform, source_key)
);

create index if not exists nextvo_suppliers_name_idx on public.nextvo_suppliers (lower(name));
create index if not exists nextvo_suppliers_platform_idx on public.nextvo_suppliers (source_platform, last_checked_at desc);

-- -------------------------------------------------------------------------------------
-- Supplier products
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_supplier_products (
  id uuid primary key default gen_random_uuid(),
  supplier_id uuid not null references public.nextvo_suppliers(id) on delete cascade,
  source_platform text not null,
  /* Normalised source URL path — the dedupe key. */
  source_key text not null,
  name text not null,
  description text,
  category text,
  brand text,
  sku text,
  price numeric(14, 2),
  currency text not null default 'NGN',
  /* Unit the price is quoted per: pieces, sets, boxes... Recorded, never converted. */
  price_unit text,
  images jsonb not null default '[]'::jsonb,
  variants jsonb not null default '[]'::jsonb,
  stock_status text check (stock_status in ('in_stock', 'out_of_stock', 'unknown')),
  stock_note text,
  moq text,
  shipping text,
  country_of_origin text,
  location text,
  /* Rating, sold counts, verification badges — public indicators, never sales claims. */
  signals jsonb not null default '{}'::jsonb,
  source_url text not null,
  first_seen_at timestamptz not null default now(),
  last_discovered_at timestamptz not null default now(),
  last_updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (source_platform, source_key)
);

create index if not exists nextvo_supplier_products_supplier_idx
  on public.nextvo_supplier_products (supplier_id, last_discovered_at desc);
create index if not exists nextvo_supplier_products_name_idx
  on public.nextvo_supplier_products (lower(name));
create index if not exists nextvo_supplier_products_category_idx
  on public.nextvo_supplier_products (source_platform, category);

-- -------------------------------------------------------------------------------------
-- Product research (web search findings)
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_research (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid references auth.users(id) on delete set null default auth.uid(),
  query text not null,
  category text,
  intent text not null default 'web_products'
    check (intent in ('web_products', 'market', 'trends', 'prices', 'use_cases')),
  /* Raw findings: title, url, snippet, published date, relevance score. */
  findings jsonb not null default '[]'::jsonb,
  /* What kind of evidence exists: search relevance, popularity indicators, estimates. */
  evidence jsonb not null default '{}'::jsonb,
  source text not null default 'tavily',
  researched_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists nextvo_product_research_recent_idx
  on public.nextvo_product_research (researched_at desc);
create index if not exists nextvo_product_research_category_idx
  on public.nextvo_product_research (category, researched_at desc);

-- -------------------------------------------------------------------------------------
-- Product matches: researched product ↔ supplier product
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_matches (
  id uuid primary key default gen_random_uuid(),
  research_id uuid not null references public.nextvo_product_research(id) on delete cascade,
  /* Stable key of the researched product inside the research row. */
  research_product_key text not null,
  supplier_product_id uuid not null references public.nextvo_supplier_products(id) on delete cascade,
  match_class text not null check (match_class in ('exact', 'strong', 'possible', 'none')),
  confidence numeric(3, 2) not null default 0 check (confidence >= 0 and confidence <= 1),
  /* Which signals produced the class: name, brand, model, specs, variants, image. */
  evidence jsonb not null default '[]'::jsonb,
  last_checked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (research_id, research_product_key, supplier_product_id)
);

create index if not exists nextvo_product_matches_research_idx
  on public.nextvo_product_matches (research_id, match_class, confidence desc);
create index if not exists nextvo_product_matches_product_idx
  on public.nextvo_product_matches (supplier_product_id);

-- -------------------------------------------------------------------------------------
-- Product import review queue
--
-- A candidate is prepared by Zenitsu and decided by the owner. There is no code path in
-- this migration — or anywhere in the application — that moves a candidate into
-- `products`. Approval hands the candidate to the existing product editor.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_import_reviews (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid references auth.users(id) on delete set null default auth.uid(),
  /* Dedupe: one pending candidate per supplier product (or per research key). */
  candidate_key text not null,
  status text not null default 'pending'
    check (status in ('pending', 'handed_off', 'rejected')),
  /* name, description, images, category, variants, moq, shipping, price, currency... */
  product jsonb not null default '{}'::jsonb,
  /* supplier name, url, platform, location, stock, signals */
  supplier jsonb not null default '{}'::jsonb,
  /* research query, market prices, evidence, sources, researched_at */
  research jsonb,
  /* estimated NGN selling price + the assumptions behind it, or a refusal to estimate */
  estimate jsonb,
  source_product_id uuid references public.nextvo_supplier_products(id) on delete set null,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null,
  decision_note text
);

create index if not exists nextvo_product_import_reviews_status_idx
  on public.nextvo_product_import_reviews (status, created_at desc);

/* One live candidate per source product: asking twice must update, not duplicate. */
create unique index if not exists nextvo_product_import_reviews_pending_unique
  on public.nextvo_product_import_reviews (candidate_key)
  where status = 'pending';

-- -------------------------------------------------------------------------------------
-- Crawler activity
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_crawler_runs (
  id bigint generated always as identity primary key,
  source text not null,
  query text,
  search_request text,
  status text not null default 'running'
    check (status in ('running', 'completed', 'failed', 'refused')),
  records_discovered integer not null default 0,
  records_new integer not null default 0,
  records_updated integer not null default 0,
  error text,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  duration_ms integer
);

create index if not exists nextvo_crawler_runs_recent_idx
  on public.nextvo_crawler_runs (started_at desc);
create index if not exists nextvo_crawler_runs_source_window_idx
  on public.nextvo_crawler_runs (source, started_at desc);

-- -------------------------------------------------------------------------------------
-- Rate limiting for the crawler
--
-- Counted from the runs table, so the limit survives a cold start and is visible in the
-- same place as the activity it throttles. Admin-only, like every function here.
-- -------------------------------------------------------------------------------------
create or replace function public.nextvo_crawler_rate_allow(
  p_source text,
  p_max integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
stable
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_count integer;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  select count(*) into v_count
    from public.nextvo_crawler_runs
   where source = p_source
     and started_at >= now() - make_interval(secs => greatest(coalesce(p_window_seconds, 3600), 1));
  return v_count < greatest(coalesce(p_max, 10), 1);
end;
$$;
revoke all on function public.nextvo_crawler_rate_allow(text, integer, integer) from public, anon;
grant execute on function public.nextvo_crawler_rate_allow(text, integer, integer) to authenticated;

-- -------------------------------------------------------------------------------------
-- Row level security
-- -------------------------------------------------------------------------------------
alter table public.nextvo_supplier_sources enable row level security;
alter table public.nextvo_suppliers enable row level security;
alter table public.nextvo_supplier_products enable row level security;
alter table public.nextvo_product_research enable row level security;
alter table public.nextvo_product_matches enable row level security;
alter table public.nextvo_product_import_reviews enable row level security;
alter table public.nextvo_crawler_runs enable row level security;

drop policy if exists "nextvo admins manage supplier sources" on public.nextvo_supplier_sources;
create policy "nextvo admins manage supplier sources" on public.nextvo_supplier_sources
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins manage suppliers" on public.nextvo_suppliers;
create policy "nextvo admins manage suppliers" on public.nextvo_suppliers
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins manage supplier products" on public.nextvo_supplier_products;
create policy "nextvo admins manage supplier products" on public.nextvo_supplier_products
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins manage product research" on public.nextvo_product_research;
create policy "nextvo admins manage product research" on public.nextvo_product_research
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins manage product matches" on public.nextvo_product_matches;
create policy "nextvo admins manage product matches" on public.nextvo_product_matches
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins manage import reviews" on public.nextvo_product_import_reviews;
create policy "nextvo admins manage import reviews" on public.nextvo_product_import_reviews
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins read crawler runs" on public.nextvo_crawler_runs;
create policy "nextvo admins read crawler runs" on public.nextvo_crawler_runs
  for select to authenticated
  using (public.nextvo_is_admin());

drop policy if exists "nextvo admins record crawler runs" on public.nextvo_crawler_runs;
create policy "nextvo admins record crawler runs" on public.nextvo_crawler_runs
  for insert to authenticated
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins update crawler runs" on public.nextvo_crawler_runs;
create policy "nextvo admins update crawler runs" on public.nextvo_crawler_runs
  for update to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

-- -------------------------------------------------------------------------------------
-- Privileges: authenticated admins only. Nothing is granted to anon or to public.
-- -------------------------------------------------------------------------------------
revoke all on public.nextvo_supplier_sources from anon;
revoke all on public.nextvo_suppliers from anon;
revoke all on public.nextvo_supplier_products from anon;
revoke all on public.nextvo_product_research from anon;
revoke all on public.nextvo_product_matches from anon;
revoke all on public.nextvo_product_import_reviews from anon;
revoke all on public.nextvo_crawler_runs from anon;

grant select, insert, update on public.nextvo_supplier_sources to authenticated;
grant select, insert, update, delete on public.nextvo_suppliers to authenticated;
grant select, insert, update, delete on public.nextvo_supplier_products to authenticated;
grant select, insert, update, delete on public.nextvo_product_research to authenticated;
grant select, insert, update, delete on public.nextvo_product_matches to authenticated;
grant select, insert, update, delete on public.nextvo_product_import_reviews to authenticated;
grant select, insert, update on public.nextvo_crawler_runs to authenticated;

commit;
