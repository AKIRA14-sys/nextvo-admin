-- Additive Problem-Solving Finds and product demonstration-video extension.
-- Apply after 20261227215457_nextvo_product_save_transaction_repair.sql and
-- 20261228120000_nextvo_preorder_storefront_contract.sql. This file does not edit
-- historical migrations, does not create a second product/pre-order workflow, and
-- has not been executed against a live Supabase project by this repository change.
--
-- The existing five-argument nextvo_admin_save_product_with_preorder RPC is kept.
-- Classification is read from p_product; optional video metadata is read from the
-- admin-only p_private.video member. No binary video is stored in PostgreSQL.

begin;

create table if not exists public.problem_solving_subcategories (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null unique,
  active boolean not null default true,
  display_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- These are intentionally not rows in categories/subcategories. Normal category
-- lists therefore cannot accidentally contain Problem-Solving Finds.
insert into public.problem_solving_subcategories (slug, name, display_order) values
  ('personal-care-solutions', 'Personal Care Solutions', 1),
  ('kitchen-food-solutions', 'Kitchen & Food Solutions', 2),
  ('home-cleaning-solutions', 'Home & Cleaning Solutions', 3),
  ('smart-tech-solutions', 'Smart Tech Solutions', 4),
  ('daily-convenience', 'Daily Convenience', 5),
  ('travel-outdoor-solutions', 'Travel & Outdoor Solutions', 6)
on conflict (slug) do nothing;

alter table public.problem_solving_subcategories enable row level security;
revoke all on public.problem_solving_subcategories from anon, authenticated;
grant select on public.problem_solving_subcategories to anon, authenticated;
do $$
begin
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='problem_solving_subcategories' and policyname='nextvo public reads active problem solving subcategories') then
    create policy "nextvo public reads active problem solving subcategories"
      on public.problem_solving_subcategories for select to anon, authenticated
      using (active = true);
  end if;
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='problem_solving_subcategories' and policyname='nextvo admin manages problem solving subcategories') then
    create policy "nextvo admin manages problem solving subcategories"
      on public.problem_solving_subcategories for all to authenticated
      using (public.nextvo_is_admin()) with check (public.nextvo_is_admin());
  end if;
end $$;

alter table public.products add column if not exists is_problem_solving boolean not null default false;
alter table public.products add column if not exists problem_solving_subcategory_id uuid;
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid='public.products'::regclass and conname='nextvo_products_problem_solving_fk') then
    alter table public.products add constraint nextvo_products_problem_solving_fk
      foreign key (problem_solving_subcategory_id) references public.problem_solving_subcategories(id) on delete restrict;
  end if;
  if not exists (select 1 from pg_constraint where conrelid='public.products'::regclass and conname='nextvo_products_problem_solving_clear_check') then
    alter table public.products add constraint nextvo_products_problem_solving_clear_check
      check (is_problem_solving or problem_solving_subcategory_id is null);
  end if;
  if not exists (select 1 from pg_constraint where conrelid='public.products'::regclass and conname='nextvo_products_problem_solving_publish_check') then
    alter table public.products add constraint nextvo_products_problem_solving_publish_check
      check (not is_problem_solving or problem_solving_subcategory_id is not null or not active);
  end if;
end $$;

-- Enforce the same rule for service-role, bulk, mobile and other existing writers.
-- The check constraints handle NULL/OFF consistency; this trigger also rejects an
-- inactive subcategory on every insert or publication update.
create or replace function public.nextvo_validate_problem_solving_product()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
begin
  if new.is_problem_solving and new.problem_solving_subcategory_id is not null
     and not exists (
       select 1 from public.problem_solving_subcategories
       where id = new.problem_solving_subcategory_id and active = true
     ) then
    raise exception 'Choose an active Problem-Solving subcategory';
  end if;
  if new.is_problem_solving and new.problem_solving_subcategory_id is null and new.active then
    raise exception 'Choose a Problem-Solving subcategory before publishing';
  end if;
  if not new.is_problem_solving and new.problem_solving_subcategory_id is not null then
    raise exception 'Turn off Problem-Solving Finds to clear its subcategory';
  end if;
  return new;
end;
$$;
do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgname = 'nextvo_validate_problem_solving_product' and tgrelid = 'public.products'::regclass
  ) then
    create trigger nextvo_validate_problem_solving_product
      before insert or update of is_problem_solving, problem_solving_subcategory_id, active on public.products
      for each row execute function public.nextvo_validate_problem_solving_product();
  end if;
end $$;

create table if not exists public.product_videos (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  source_type text not null check (source_type in ('url','upload')),
  video_url text,
  storage_path text,
  poster_url text,
  thumbnail_url text,
  mime_type text,
  size_bytes bigint,
  rights_confirmed boolean not null default false,
  status text not null default 'draft' check (status in ('draft','pending','approved','rejected')),
  active boolean not null default false,
  is_primary boolean not null default true,
  sort_order integer not null default 0,
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  approved_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  approved_at timestamptz,
  check (
    (source_type = 'url' and video_url is not null and storage_path is null
      and mime_type is null and size_bytes is null and rights_confirmed = true)
    or
    (source_type = 'upload' and storage_path is not null and video_url is null
      and mime_type in ('video/mp4','video/webm') and size_bytes between 1 and 104857600)
  ),
  check (poster_url is null or poster_url like 'https://%'),
  check (thumbnail_url is null or thumbnail_url like 'https://%'),
  check (not active or status = 'approved')
);
create unique index if not exists nextvo_product_videos_one_primary_idx
  on public.product_videos(product_id) where is_primary;
create index if not exists nextvo_product_videos_public_idx
  on public.product_videos(product_id, status, active) where status = 'approved' and active = true;

alter table public.product_videos enable row level security;
revoke all on public.product_videos from anon, authenticated;
grant select on public.product_videos to authenticated;
do $$
begin
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='product_videos' and policyname='nextvo admin manages product videos') then
    create policy "nextvo admin manages product videos"
      on public.product_videos for all to authenticated
      using (public.nextvo_is_admin()) with check (public.nextvo_is_admin());
  end if;
end $$;

-- The private bucket is created only when Supabase Storage is present. The guarded
-- server routes use the service role; browsers never receive a public object URL for
-- an unapproved upload.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('product-videos', 'product-videos', false, 104857600, array['video/mp4','video/webm'])
    on conflict (id) do update set public = false;
  end if;
end $$;

create or replace function public.nextvo_admin_save_product_video(p_product_id uuid, p_video jsonb)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_action text;
  v_id uuid;
  v_video jsonb;
  v_existing public.product_videos%rowtype;
  v_source_type text;
  v_video_url text;
  v_storage_path text;
  v_poster_url text;
  v_thumbnail_url text;
  v_mime_type text;
  v_size_bytes bigint;
  v_rights boolean;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_product_id is null or not exists (select 1 from public.products where id = p_product_id) then
    raise exception 'Product not found';
  end if;
  if p_video is null or p_video = 'null'::jsonb then return null; end if;
  if jsonb_typeof(p_video) <> 'object' then raise exception 'Video configuration must be an object'; end if;
  v_action := coalesce(p_video ->> 'action', '');

  if v_action = 'remove' then
    v_id := nullif(p_video ->> 'id', '')::uuid;
    if v_id is null then raise exception 'A video ID is required for removal'; end if;
    delete from public.product_videos where id = v_id and product_id = p_product_id returning id into v_id;
    if v_id is null then raise exception 'Video not found'; end if;
    return v_id;
  end if;
  if v_action <> 'upsert' then raise exception 'Unknown video action'; end if;

  v_video := p_video -> 'video';
  if v_video is null or jsonb_typeof(v_video) <> 'object' then raise exception 'Video metadata must be an object'; end if;
  v_id := nullif(p_video ->> 'id', '')::uuid;
  if v_id is not null then
    select * into v_existing from public.product_videos where id = v_id and product_id = p_product_id for update;
    if not found then raise exception 'Video not found'; end if;
  else
    select * into v_existing from public.product_videos where product_id = p_product_id and is_primary for update;
    if found then v_id := v_existing.id; end if;
  end if;

  v_source_type := v_video ->> 'source_type';
  if v_source_type is null or v_source_type not in ('url','upload') then raise exception 'Video source must be url or upload'; end if;
  v_video_url := nullif(v_video ->> 'video_url', '');
  v_storage_path := nullif(v_video ->> 'storage_path', '');
  v_poster_url := nullif(v_video ->> 'poster_url', '');
  v_thumbnail_url := nullif(v_video ->> 'thumbnail_url', '');
  v_mime_type := nullif(v_video ->> 'mime_type', '');
  v_size_bytes := nullif(v_video ->> 'size_bytes', '')::bigint;
  v_rights := coalesce((v_video ->> 'rights_confirmed')::boolean, false);

  if v_source_type = 'url' then
    if v_video_url is null or length(v_video_url) > 2048 or v_storage_path is not null or not v_rights then
      raise exception 'A trusted HTTPS video URL and usage-rights confirmation are required';
    end if;
    if v_video_url !~ '^https://' or v_video_url ~ '^https://[^/]*@' then
      raise exception 'Video URL must be public HTTPS without embedded credentials';
    end if;
    v_mime_type := null;
    v_size_bytes := null;
  else
    if v_storage_path is null or length(v_storage_path) > 1000
       or v_storage_path like '/%' or position(chr(92) in v_storage_path) > 0 or position('..' in v_storage_path) > 0
       or v_storage_path ~ '[^A-Za-z0-9._/-]' or v_storage_path ~ '^https?://' then
      raise exception 'Invalid private video Storage path';
    end if;
    if v_mime_type is null or v_mime_type not in ('video/mp4','video/webm') or v_size_bytes is null
       or v_size_bytes < 1 or v_size_bytes > 104857600 then
      raise exception 'Video must be a non-empty MP4 or WebM no larger than 100 MB';
    end if;
    -- A newly attached object must belong to the signed-in uploader. An existing
    -- path is allowed to remain attached when another admin edits its metadata.
    if v_existing.storage_path is distinct from v_storage_path then
      if auth.uid() is null or v_storage_path !~ (
        '^' || auth.uid()::text ||
        '/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}[.](mp4|webm)$'
      ) then
        raise exception 'New video uploads must use the signed-in administrator Storage prefix';
      end if;
      if (v_mime_type = 'video/mp4' and v_storage_path !~ '[.]mp4$')
         or (v_mime_type = 'video/webm' and v_storage_path !~ '[.]webm$') then
        raise exception 'Video file extension must match its MP4 or WebM type';
      end if;
    end if;
    v_video_url := null;
    v_rights := true;
  end if;
  if v_poster_url is not null and (length(v_poster_url) > 2048 or v_poster_url !~ '^https://' or v_poster_url ~ '^https://[^/]*@') then
    raise exception 'Poster URL must be public HTTPS without embedded credentials';
  end if;
  if v_thumbnail_url is not null and (length(v_thumbnail_url) > 2048 or v_thumbnail_url !~ '^https://' or v_thumbnail_url ~ '^https://[^/]*@') then
    raise exception 'Thumbnail URL must be public HTTPS without embedded credentials';
  end if;

  -- Every new or replaced source starts unpublished. An administrator must explicitly
  -- approve and activate it through the separate status function below.
  if v_id is not null then
    update public.product_videos set
      source_type = v_source_type, video_url = v_video_url, storage_path = v_storage_path,
      poster_url = v_poster_url, thumbnail_url = v_thumbnail_url, mime_type = v_mime_type,
      size_bytes = v_size_bytes, rights_confirmed = v_rights, status = 'draft', active = false,
      approved_at = null, approved_by = null, updated_by = auth.uid(), updated_at = now()
    where id = v_id and product_id = p_product_id returning id into v_id;
  else
    insert into public.product_videos (
      product_id, source_type, video_url, storage_path, poster_url, thumbnail_url,
      mime_type, size_bytes, rights_confirmed, status, active, is_primary, created_by, updated_by
    ) values (
      p_product_id, v_source_type, v_video_url, v_storage_path, v_poster_url, v_thumbnail_url,
      v_mime_type, v_size_bytes, v_rights, 'draft', false, true, auth.uid(), auth.uid()
    ) returning id into v_id;
  end if;
  return v_id;
end;
$$;
alter function public.nextvo_admin_save_product_video(uuid,jsonb) owner to postgres;
revoke all on function public.nextvo_admin_save_product_video(uuid,jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product_video(uuid,jsonb) to authenticated;

create or replace function public.nextvo_admin_set_product_video_status(p_video_id uuid, p_status text, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_video public.product_videos%rowtype;
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('draft','pending','approved','rejected') then raise exception 'Invalid video status'; end if;
  if coalesce(p_active, false) and p_status <> 'approved' then raise exception 'Only approved videos can be active'; end if;
  select * into v_video from public.product_videos where id = p_video_id for update;
  if not found then raise exception 'Video not found'; end if;
  if p_status = 'approved' and v_video.source_type = 'url' and not v_video.rights_confirmed then
    raise exception 'External video usage rights must be confirmed before approval';
  end if;
  update public.product_videos set
    status = p_status,
    active = coalesce(p_active, false),
    approved_at = case when p_status = 'approved' and v_video.status <> 'approved' then now() else v_video.approved_at end,
    approved_by = case when p_status = 'approved' then coalesce(v_video.approved_by, auth.uid()) else null end,
    updated_by = auth.uid(), updated_at = now()
  where id = p_video_id;
  return jsonb_build_object('id', p_video_id, 'status', p_status, 'active', coalesce(p_active, false));
end;
$$;
alter function public.nextvo_admin_set_product_video_status(uuid,text,boolean) owner to postgres;
revoke all on function public.nextvo_admin_set_product_video_status(uuid,text,boolean) from public, anon;
grant execute on function public.nextvo_admin_set_product_video_status(uuid,text,boolean) to authenticated;

-- Read private video object paths before the existing product-delete cascade. The
-- caller can then remove those objects through its Admin-only Storage route.
create or replace function public.nextvo_admin_product_video_storage_paths(p_product_id uuid)
returns table(storage_path text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if not public.nextvo_is_admin() then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;
  return query
    select videos.storage_path
    from public.product_videos videos
    where videos.product_id = p_product_id and videos.storage_path is not null;
end;
$$;
alter function public.nextvo_admin_product_video_storage_paths(uuid) owner to postgres;
revoke all on function public.nextvo_admin_product_video_storage_paths(uuid) from public, anon;
grant execute on function public.nextvo_admin_product_video_storage_paths(uuid) to authenticated;

-- Safe public metadata only. The view owner must be the Postgres owner, not an
-- RLS-restricted browser role. It deliberately omits storage_path, supplier fields,
-- approval audit fields and every private Admin column.
create or replace view public.nextvo_public_product_videos as
select
  v.id,
  v.product_id,
  p.slug as product_slug,
  case when v.source_type = 'url' then v.video_url else null end as video_url,
  v.poster_url,
  v.thumbnail_url,
  v.mime_type,
  v.is_primary,
  case
    when v.source_type = 'url' then v.video_url
    else '/api/public/product-videos/' || v.id::text
  end as playback_url
from public.product_videos v
join public.products p on p.id = v.product_id and p.active = true
join public.nextvo_admin_product_details d on d.product_id = p.id and d.status = 'published'
where v.status = 'approved' and v.active = true;
alter view public.nextvo_public_product_videos owner to postgres;
revoke all on public.nextvo_public_product_videos from public, anon, authenticated;
grant select on public.nextvo_public_product_videos to anon, authenticated;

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
  v_existing_is_problem_solving boolean;
  v_existing_problem_solving_subcategory_id uuid;
  v_next_is_problem_solving boolean := false;
  v_next_problem_solving_subcategory_id uuid;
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
    select active, slug, is_problem_solving, problem_solving_subcategory_id
      into v_existing_active, v_existing_slug, v_existing_is_problem_solving,
           v_existing_problem_solving_subcategory_id
      from public.products where id = v_client_id for update;
    if found and v_existing_active is true
       and nullif(trim(p_product ->> 'slug'), '') is distinct from v_existing_slug then
      raise exception 'Published product slug cannot be changed; restore the existing URL slug.'
        using errcode = 'P0001';
    end if;
  end if;
  if v_status not in ('draft','published','unpublished','unavailable') then raise exception 'Invalid publishing state'; end if;

  -- Classification is optional on drafts, but a published Problem-Solving product
  -- must always have an active, separate subcategory. Omitted keys preserve the
  -- existing value for older five-argument RPC callers.
  v_next_is_problem_solving := case
    when p_product ? 'is_problem_solving' then coalesce((p_product ->> 'is_problem_solving')::boolean, false)
    else coalesce(v_existing_is_problem_solving, false)
  end;
  v_next_problem_solving_subcategory_id := case
    when not v_next_is_problem_solving then null
    when p_product ? 'problem_solving_subcategory_id' then nullif(p_product ->> 'problem_solving_subcategory_id','')::uuid
    else v_existing_problem_solving_subcategory_id
  end;
  if v_next_is_problem_solving and v_next_problem_solving_subcategory_id is not null
     and not exists (
       select 1 from public.problem_solving_subcategories
       where id = v_next_problem_solving_subcategory_id and active = true
     ) then
    raise exception 'Choose an active Problem-Solving subcategory';
  end if;
  if v_next_is_problem_solving and v_next_problem_solving_subcategory_id is null and v_status = 'published' then
    raise exception 'Choose a Problem-Solving subcategory before publishing';
  end if;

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
    insert into public.products (id, category_id, subcategory_id, is_problem_solving, problem_solving_subcategory_id, slug, name, description, brand, price_ngn, compare_at_price_ngn, currency_code, image_url, stock_quantity, featured, is_new_arrival, active, attributes, search_terms)
    values (
      coalesce(v_client_id, gen_random_uuid()), v_category_id, nullif(p_product ->> 'subcategory_id','')::uuid, v_next_is_problem_solving, v_next_problem_solving_subcategory_id, trim(p_product ->> 'slug'), trim(p_product ->> 'name'), coalesce(p_product ->> 'description',''), nullif(trim(p_product ->> 'brand'),''), (p_product ->> 'price_ngn')::numeric,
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
      is_problem_solving = v_next_is_problem_solving,
      problem_solving_subcategory_id = v_next_problem_solving_subcategory_id,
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

  -- Optional video metadata is admin-only input. The writer resets new/replaced
  -- videos to draft/inactive; approval has its own guarded RPC.
  perform public.nextvo_admin_save_product_video(v_id, p_private -> 'video');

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
-- Keep the original combined wrapper and its five-argument signature intact. It calls
-- the replaced base writer above, then runs the unchanged pre-order writer in the same
-- transaction. Older callers that omit classification/video retain their old behavior.
alter function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) owner to postgres;
revoke all on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb) to authenticated;

do $$
declare
  v_owner name;
begin
  if exists (select 1 from pg_roles where rolname = 'postgres') then
    grant select, insert, update, delete on public.product_videos to postgres;
    grant select on public.problem_solving_subcategories to postgres;
  end if;
  select pg_get_userbyid(proowner) into v_owner
  from pg_proc
  where oid = 'public.nextvo_admin_save_product(jsonb,jsonb,jsonb,jsonb)'::regprocedure;
  if v_owner is null then raise exception 'nextvo_admin_save_product was not created'; end if;
  if not has_table_privilege(v_owner, 'public.product_videos', 'SELECT')
     or not has_table_privilege(v_owner, 'public.product_videos', 'INSERT')
     or not has_table_privilege(v_owner, 'public.product_videos', 'UPDATE')
     or not has_table_privilege(v_owner, 'public.product_videos', 'DELETE')
     or not has_table_privilege(v_owner, 'public.problem_solving_subcategories', 'SELECT') then
    raise exception 'Definer % cannot write every table required by the additive product save', v_owner;
  end if;
end $$;

commit;
