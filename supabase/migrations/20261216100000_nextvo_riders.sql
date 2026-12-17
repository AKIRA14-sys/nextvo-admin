-- =====================================================================================
-- RIDER MANAGEMENT — profiles and a per-order delivery timeline.
--
-- Design constraints from the brief:
--   * Inspect before adding: the orders table ALREADY stores rider_name / rider_phone
--     (free text, used by the storefront packing slip). This migration does not touch
--     orders; it adds the missing profile registry and an auditable delivery timeline,
--     and the Admin writes the chosen rider's name/phone back into those existing
--     columns so every current consumer keeps working.
--   * Riders never get admin rights. There is no rider login, no rider role, and no
--     grant that lets a non-admin read these tables: every policy requires
--     nextvo_is_admin() AND admin_id = auth.uid(). A future rider-facing surface must
--     go through a dedicated minimal-read API, not these tables (documented in
--     docs/STOREFRONT_CONTRACT.md).
--   * Payment status stays on orders.payment_status; delivery status lives here as an
--     append-only timeline. The two are never mixed.
--   * Nothing existing is dropped, renamed or re-granted to anon.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. Rider profiles — one row per rider, scoped to the admin who owns the delivery work.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_riders (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (length(btrim(name)) between 2 and 120),
  phone text check (phone is null or btrim(phone) ~ '^\+?[0-9][0-9 ()-]{5,19}$'),
  email text check (email is null or btrim(email) ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  vehicle_type text check (vehicle_type is null or length(btrim(vehicle_type)) <= 60),
  vehicle_plate text check (vehicle_plate is null or length(btrim(vehicle_plate)) <= 20),
  service_area text check (service_area is null or length(btrim(service_area)) <= 120),
  available boolean not null default true,
  active boolean not null default true,
  notes text check (notes is null or length(notes) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists nextvo_riders_admin_idx
  on public.nextvo_riders(admin_id, active);

alter table public.nextvo_riders enable row level security;

drop policy if exists "nextvo admins manage their riders" on public.nextvo_riders;
create policy "nextvo admins manage their riders" on public.nextvo_riders
  for all to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid())
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_riders from anon;
grant select, insert, update, delete on public.nextvo_riders to authenticated;

-- -------------------------------------------------------------------------------------
-- 2. Delivery timeline — append-only facts about one order's journey.
--
--    The eight statuses are the workflow from the brief. `awaiting_assignment` is
--    recorded when an order first needs a rider; every later transition is a new row
--    with its own timestamp, so the history cannot be rewritten by editing a status.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_delivery_events (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references auth.users(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  rider_id uuid references public.nextvo_riders(id) on delete set null,
  status text not null
    check (status in (
      'awaiting_assignment', 'assigned', 'accepted', 'picked_up',
      'in_transit', 'delivered', 'failed', 'returned'
    )),
  note text check (note is null or length(note) <= 500),
  created_at timestamptz not null default now()
);

create index if not exists nextvo_delivery_events_order_idx
  on public.nextvo_delivery_events(admin_id, order_id, created_at desc);
create index if not exists nextvo_delivery_events_rider_idx
  on public.nextvo_delivery_events(admin_id, rider_id, created_at desc);

alter table public.nextvo_delivery_events enable row level security;

drop policy if exists "nextvo admins read their delivery events" on public.nextvo_delivery_events;
create policy "nextvo admins read their delivery events" on public.nextvo_delivery_events
  for select to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid());

drop policy if exists "nextvo admins insert their delivery events" on public.nextvo_delivery_events;
create policy "nextvo admins insert their delivery events" on public.nextvo_delivery_events
  for insert to authenticated
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

drop policy if exists "nextvo admins update their delivery events" on public.nextvo_delivery_events;
create policy "nextvo admins update their delivery events" on public.nextvo_delivery_events
  for update to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid())
  with check (public.nextvo_is_admin() and admin_id = auth.uid());

drop policy if exists "nextvo admins delete their delivery events" on public.nextvo_delivery_events;
create policy "nextvo admins delete their delivery events" on public.nextvo_delivery_events
  for delete to authenticated
  using (public.nextvo_is_admin() and admin_id = auth.uid());

revoke all on public.nextvo_delivery_events from anon;
grant select, insert, update, delete on public.nextvo_delivery_events to authenticated;

commit;
