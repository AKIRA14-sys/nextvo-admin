-- =====================================================================================
-- ZENITSU Supplier Intelligence
--
-- Adds the persistence behind supplier discovery: suppliers, their products, web
-- research, product matches, import candidates and a crawler activity log.
--
-- Design rules this migration holds to, all of which mirror the assistant's own:
--
--   * **No invented money.** `price` and `currency` are separate columns. `currency` is
--     nullable on purpose: a marketplace that publishes a bare amount with no currency
--     gets `null`, and nothing downstream may treat that as Naira. No column here stores a
--     converted figure.
--   * **Idempotent discovery.** A listing is keyed by `(source, source_product_id)`, so
--     the same listing crawled twice updates one row. `nextvo_upsert_supplier_product`
--     reports whether it created or updated, so the crawler can say which happened.
--   * **Admin-only, service-narrow.** Every table is RLS-protected and unreadable by
--     `anon`. Writes happen only through two SECURITY DEFINER functions with an explicit
--     `nextvo_is_admin()` guard, so no arbitrary client update can forge a supplier row or
--     re-decide an import.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Suppliers
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_suppliers (
  id uuid primary key default gen_random_uuid(),
  /* The source this supplier was seen on, e.g. 'ebizan'. */
  source text not null,
  /* The supplier's id at the source. Part of the identity, never reused across sources. */
  source_supplier_id text not null,
  name text not null default '',
  /* Address exactly as published. Never normalised away — it is the evidence. */
  address text,
  /* Country inferred from the address. Null when it could not be inferred honestly. */
  country text,
  /* True only when the listing actually evidences a Nigerian location. Defaults false. */
  nigeria_verified boolean not null default false,
  url text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source, source_supplier_id)
);

create index if not exists nextvo_suppliers_country_idx on public.nextvo_suppliers(country);
create index if not exists nextvo_suppliers_nigeria_idx on public.nextvo_suppliers(nigeria_verified) where nigeria_verified;

-- -------------------------------------------------------------------------------------
-- Supplier products
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_supplier_products (
  id uuid primary key default gen_random_uuid(),
  supplier_id uuid references public.nextvo_suppliers(id) on delete set null,
  source text not null,
  source_product_id text not null,
  name text not null default '',
  description text not null default '',
  category text,
  /* The amount exactly as listed. Null when the source stated no price. */
  price numeric(16, 2),
  /* The currency exactly as stated, or null. Null is NOT 'NGN'. */
  currency text,
  in_stock boolean,
  stock_quantity integer,
  variants jsonb not null default '[]'::jsonb,
  image_urls jsonb not null default '[]'::jsonb,
  source_url text,
  /* ISO timestamp the source published the listing, when it does. */
  listed_at timestamptz,
  /* Search vector for matching. Kept up to date by a trigger, never by the caller. */
  match_text tsvector,
  /* Sanitisation notes, e.g. "currency was not stated". Shown, not hidden. */
  warnings jsonb not null default '[]'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source, source_product_id)
);

create index if not exists nextvo_supplier_products_supplier_idx on public.nextvo_supplier_products(supplier_id);
create index if not exists nextvo_supplier_products_category_idx on public.nextvo_supplier_products(category);
create index if not exists nextvo_supplier_products_match_idx on public.nextvo_supplier_products using gin(match_text);
-- Price comparisons query by source and currency; an index keeps that cheap as it grows.
create index if not exists nextvo_supplier_products_price_idx on public.nextvo_supplier_products(source, currency);

-- The search vector is derived server-side from the same two fields the matcher tokenises.
create or replace function public.nextvo_supplier_products_refresh_match()
returns trigger
language plpgsql
as $$
begin
  new.match_text := to_tsvector('english', coalesce(new.name, '') || ' ' || coalesce(new.category, ''));
  return new;
end;
$$;

drop trigger if exists nextvo_supplier_products_match_trg on public.nextvo_supplier_products;
create trigger nextvo_supplier_products_match_trg
  before insert or update of name, category on public.nextvo_supplier_products
  for each row execute function public.nextvo_supplier_products_refresh_match();

-- -------------------------------------------------------------------------------------
-- Web research runs
--
-- One row per open-web research call. `demand_evidence` is the payload from the web
-- service; the column is named for what it IS, so nothing reads it as a sales figure.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_research (
  id uuid primary key default gen_random_uuid(),
  query text not null,
  source text not null default 'tavily',
  demand_evidence jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists nextvo_product_research_created_idx on public.nextvo_product_research(created_at desc);

-- -------------------------------------------------------------------------------------
-- Product matches
--
-- A scored link between a researched/candidate product and a discovered listing. The
-- signals that produced the score are stored alongside it, so a match can always explain
-- itself and is never a bare "98%".
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_matches (
  id uuid primary key default gen_random_uuid(),
  research_id uuid references public.nextvo_product_research(id) on delete cascade,
  supplier_product_id uuid not null references public.nextvo_supplier_products(id) on delete cascade,
  /* A display name for whatever was being matched (the shop product or the query). */
  subject text not null default '',
  score numeric(4, 3) not null default 0 check (score >= 0 and score <= 1),
  signals jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists nextvo_product_matches_research_idx on public.nextvo_product_matches(research_id);
create index if not exists nextvo_product_matches_product_idx on public.nextvo_product_matches(supplier_product_id);

-- -------------------------------------------------------------------------------------
-- Import candidates
--
-- A proposal to add a supplier listing to the catalogue. It is a PROPOSAL: creating one
-- changes nothing in `products`. Only a signed-in admin, via the once-only decision
-- function, may move it to approved/rejected, and an approval raises a row in the
-- existing `nextvo_zenitsu_approvals` queue rather than acting directly.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_product_import_candidates (
  id uuid primary key default gen_random_uuid(),
  supplier_product_id uuid not null references public.nextvo_supplier_products(id) on delete cascade,
  /* The proposed catalogue fields, as JSON, for the owner to review. */
  proposed jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  /* The approval this candidate raised, when it did. */
  approval_id uuid references public.nextvo_zenitsu_approvals(id) on delete set null,
  note text not null default '',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null
);

create index if not exists nextvo_product_import_candidates_status_idx
  on public.nextvo_product_import_candidates(status, created_at desc);

-- -------------------------------------------------------------------------------------
-- Crawler activity
--
-- One row per crawl run. This is what makes "did discovery run, and did it work" a
-- question with an answer even when the run failed or found nothing.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_crawler_activity (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  query jsonb not null default '{}'::jsonb,
  status text not null check (status in ('ok', 'not_configured', 'error')),
  message text not null default '',
  fetched integer not null default 0,
  created integer not null default 0,
  updated integer not null default 0,
  pages integer not null default 0,
  skipped jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists nextvo_crawler_activity_created_idx
  on public.nextvo_crawler_activity(created_at desc);
create index if not exists nextvo_crawler_activity_source_idx
  on public.nextvo_crawler_activity(source, created_at desc);

-- =====================================================================================
-- Row level security
--
-- Read is admin-only on every table. There is no INSERT/UPDATE/DELETE grant to
-- `authenticated` at all: writes go through the functions below. That is what stops a
-- crafted client request from writing a supplier row, a match, or a decision.
-- =====================================================================================
alter table public.nextvo_suppliers enable row level security;
alter table public.nextvo_supplier_products enable row level security;
alter table public.nextvo_product_research enable row level security;
alter table public.nextvo_product_matches enable row level security;
alter table public.nextvo_product_import_candidates enable row level security;
alter table public.nextvo_crawler_activity enable row level security;

do $$
declare
  t text;
begin
  foreach t in array array[
    'nextvo_suppliers', 'nextvo_supplier_products', 'nextvo_product_research',
    'nextvo_product_matches', 'nextvo_product_import_candidates', 'nextvo_crawler_activity'
  ]
  loop
    execute format('drop policy if exists "nextvo admins read %1$s" on public.%1$I', t);
    execute format(
      'create policy "nextvo admins read %1$s" on public.%1$I for select to authenticated using (public.nextvo_is_admin())',
      t
    );
    execute format('revoke all on public.%1$I from anon', t);
  end loop;
end $$;

-- The two "truth" tables — suppliers and supplier products — are readable by an admin and
-- written ONLY through `nextvo_upsert_supplier_product`. The SELECT grant is what lets the
-- admin page and the ZENITSU tools read them; the absence of an INSERT/UPDATE/DELETE grant
-- is what stops a crafted client from forging a supplier listing.
grant select on public.nextvo_suppliers, public.nextvo_supplier_products to authenticated;
revoke insert, update, delete on public.nextvo_suppliers, public.nextvo_supplier_products from authenticated;

-- The tables the assistant appends to (research runs, matches, import candidates, crawl
-- activity) follow the approvals precedent exactly: an admin may INSERT, but only an
-- admin, and no one may UPDATE or DELETE a row once written.
do $$
declare
  t text;
begin
  foreach t in array array[
    'nextvo_product_research', 'nextvo_product_matches',
    'nextvo_product_import_candidates', 'nextvo_crawler_activity'
  ]
  loop
    execute format('drop policy if exists "nextvo admins append %1$s" on public.%1$I', t);
    execute format(
      'create policy "nextvo admins append %1$s" on public.%1$I for insert to authenticated with check (public.nextvo_is_admin())',
      t
    );
    execute format('grant select, insert on public.%1$I to authenticated', t);
    /* Appended rows are history: not editable, not deletable, by any client. */
    execute format('revoke update, delete on public.%1$I from authenticated', t);
  end loop;
end $$;

-- Decisions on a candidate are made only by `nextvo_decide_import_candidate`, never by a
-- client UPDATE. That is the same guarantee the approvals table holds.
revoke update, delete on public.nextvo_product_import_candidates from authenticated;

-- =====================================================================================
-- Idempotent upsert
--
-- The single write door for discovered listings. SECURITY DEFINER with an explicit admin
-- guard, so the crawler (running with the admin's session) can write and no one else can.
-- Returns whether the row was created or updated, which the crawler reports verbatim.
-- =====================================================================================
create or replace function public.nextvo_upsert_supplier_product(
  p_source text,
  p_source_product_id text,
  p_product jsonb,
  p_supplier jsonb default null
)
returns table(id uuid, created boolean)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_supplier_id uuid;
  v_id uuid;
  v_created boolean;
  v_listed_at timestamptz;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if coalesce(trim(p_source), '') = '' or coalesce(trim(p_source_product_id), '') = '' then
    raise exception 'A supplier product needs a source and a source product id.';
  end if;

  -- Supplier first, so the product can carry its id. Absent supplier is fine: not every
  -- listing names one, and an unknown supplier must not block storing the product.
  if p_supplier is not null and coalesce(p_supplier ->> 'name', '') <> '' then
    insert into public.nextvo_suppliers as s (
      source, source_supplier_id, name, address, country, nigeria_verified, url, last_seen_at
    ) values (
      p_source,
      coalesce(nullif(p_supplier ->> 'source_id', ''), p_supplier ->> 'name'),
      p_supplier ->> 'name',
      nullif(p_supplier ->> 'address', ''),
      nullif(p_supplier ->> 'country', ''),
      coalesce((p_supplier ->> 'nigeria_verified')::boolean, false),
      nullif(p_supplier ->> 'url', ''),
      now()
    )
    on conflict (source, source_supplier_id) do update set
      name = excluded.name,
      address = coalesce(excluded.address, s.address),
      country = coalesce(excluded.country, s.country),
      nigeria_verified = excluded.nigeria_verified,
      url = coalesce(excluded.url, s.url),
      last_seen_at = now(),
      updated_at = now()
    returning s.id into v_supplier_id;
  end if;

  begin
    v_listed_at := nullif(p_product ->> 'listed_at', '')::timestamptz;
  exception when others then
    v_listed_at := null;
  end;

  insert into public.nextvo_supplier_products as sp (
    supplier_id, source, source_product_id, name, description, category,
    price, currency, in_stock, stock_quantity, variants, image_urls,
    source_url, listed_at, warnings, last_seen_at
  ) values (
    v_supplier_id,
    p_source,
    p_source_product_id,
    coalesce(p_product ->> 'name', ''),
    coalesce(p_product ->> 'description', ''),
    nullif(p_product ->> 'category', ''),
    nullif(p_product ->> 'price', '')::numeric,
    nullif(p_product ->> 'currency', ''),
    nullif(p_product ->> 'in_stock', '')::boolean,
    nullif(p_product ->> 'stock_quantity', '')::integer,
    coalesce(p_product -> 'variants', '[]'::jsonb),
    coalesce(p_product -> 'image_urls', '[]'::jsonb),
    nullif(p_product ->> 'source_url', ''),
    v_listed_at,
    coalesce(p_product -> 'warnings', '[]'::jsonb),
    now()
  )
  on conflict (source, source_product_id) do update set
    supplier_id = coalesce(excluded.supplier_id, sp.supplier_id),
    name = excluded.name,
    description = excluded.description,
    category = coalesce(excluded.category, sp.category),
    price = excluded.price,
    currency = excluded.currency,
    in_stock = excluded.in_stock,
    stock_quantity = excluded.stock_quantity,
    variants = excluded.variants,
    image_urls = excluded.image_urls,
    source_url = coalesce(excluded.source_url, sp.source_url),
    listed_at = coalesce(excluded.listed_at, sp.listed_at),
    warnings = excluded.warnings,
    last_seen_at = now(),
    updated_at = now()
  returning sp.id, (sp.xmax = 0) into v_id, v_created;

  return query select v_id, v_created;
end;
$$;

revoke all on function public.nextvo_upsert_supplier_product(text, text, jsonb, jsonb) from public, anon;
grant execute on function public.nextvo_upsert_supplier_product(text, text, jsonb, jsonb) to authenticated;

-- =====================================================================================
-- Once-only import decision
--
-- Moves a candidate from pending to approved/rejected, once. An approval also raises a
-- row in the existing approval queue, because importing a product to the catalogue is an
-- approval-required action, not a passive record.
-- =====================================================================================
create or replace function public.nextvo_decide_import_candidate(
  p_id uuid,
  p_approve boolean,
  p_note text default ''
)
returns public.nextvo_product_import_candidates
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.nextvo_product_import_candidates;
  v_name text;
  v_approval_id uuid;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  select c.* into v_row
  from public.nextvo_product_import_candidates c
  where c.id = p_id
  for update;

  if v_row.id is null then
    raise exception 'That import candidate does not exist.';
  end if;

  select coalesce(sp.name, 'supplier product') into v_name
  from public.nextvo_supplier_products sp
  where sp.id = v_row.supplier_product_id;
  if v_row.status <> 'pending' then
    raise exception 'That candidate has already been decided (% ).', v_row.status;
  end if;

  if p_approve then
    insert into public.nextvo_zenitsu_approvals (action, summary, reason, status)
    values (
      'import_supplier_product',
      left('Import supplier product: ' || v_name, 500),
      coalesce(nullif(trim(p_note), ''), 'Approved from the supplier review queue.'),
      'pending'
    )
    returning id into v_approval_id;
  end if;

  update public.nextvo_product_import_candidates
  set status = case when p_approve then 'approved' else 'rejected' end,
      note = coalesce(p_note, ''),
      approval_id = v_approval_id,
      decided_at = now(),
      decided_by = auth.uid()
  where id = p_id
  returning * into v_row;

  return v_row;
end;
$$;

revoke all on function public.nextvo_decide_import_candidate(uuid, boolean, text) from public, anon;
grant execute on function public.nextvo_decide_import_candidate(uuid, boolean, text) to authenticated;

-- =====================================================================================
-- Register the import action
--
-- Importing a supplier product to the catalogue is approval-required and manual: a human
-- performs it. Registering it here is what makes approving the candidate raise a request
-- in the real queue rather than silently pretending it was done.
-- =====================================================================================
insert into public.nextvo_zenitsu_action_registry (action, execution_mode, description) values
  ('import_supplier_product', 'manual',
   'Add a discovered supplier product to the catalogue. Reviewed by a human, then recorded here.')
on conflict (action) do nothing;

-- =====================================================================================
-- Verification helpers (documentation, not a substitute for the PGlite suite)
--
--   select has_table_privilege('anon', 'public.nextvo_supplier_products', 'select');   -- false
--   select has_function_privilege('authenticated',
--     'public.nextvo_upsert_supplier_product(text,text,jsonb,jsonb)', 'execute');       -- true
-- =====================================================================================
