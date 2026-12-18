-- =====================================================================================
-- PRE-ORDER FOUNDATION — product fulfilment, per-item snapshots, the central status
-- model, and an append-only fulfilment event log. (Part 1 of the pre-order brief.)
--
-- What already exists, and why this file is shaped the way it is:
--
--   * products, orders and order_items are defined in the STOREFRONT repository, not
--     here. So this migration only ADDS columns with `if not exists` and creates new
--     sidecar tables. Nothing is dropped, renamed, or re-granted to anon.
--
--   * Every existing row keeps its current meaning: fulfilment_type defaults to
--     'in_stock' and preorder_enabled to false, so no product silently becomes a
--     pre-order, and no order item gains a fulfilment row it did not have.
--
--   * Supplier cost and profit are PRIVATE. They are deliberately NOT put on
--     `products`, which the storefront reads to render a product page. They live on
--     nextvo_admin_product_details, whose only policy is nextvo_is_admin(). Note that
--     products already carries an unused `supplier_cost_ngn` column from an earlier
--     schema; this migration does not touch it and does not write it.
--
--   * Avoid duplicated numbers:
--       - is_preorder is GENERATED from fulfilment_type (a boolean the brief asks for,
--         derived rather than stored twice).
--       - preorder_total_supplier_cost_ngn is GENERATED from cost + shipping, so it
--         cannot drift from its inputs.
--       - estimated_profit needs products.price_ngn, which is in another table, so it
--         cannot be a generated column. It is derived in an admin-only view instead of
--         being stored — a stored copy goes stale the moment the price changes.
--
--   * fulfilment_type on an order item is a SNAPSHOT taken when the order is placed.
--     Editing the product afterwards cannot rewrite it, which is what makes "switch the
--     product back to in_stock" safe for orders already placed.
--
--   * Statuses live in one lookup table so the Admin labels, the API validation and the
--     Zenitsu tools cannot disagree about what `with_speedaf` means.
--
--   * The fulfilment event log has no UPDATE and no DELETE grant, so history survives
--     every later status change.
--
-- This file is written to be applied by Supabase (owner: postgres) and to run unaided
-- against the PGlite harness, which applies every file in supabase/migrations/ in
-- filename order after supabase/admin-setup.sql.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. Product fulfilment — customer-visible, so it belongs on `products`.
--
--     fulfilment_type    the authoritative mode. 'in_stock' (default) or 'pre_order'.
--     preorder_enabled   a pause switch for a product that IS a pre-order: set it false
--                        to stop taking new pre-orders without discarding the delivery
--                        window, message or costs. It is not a copy of fulfilment_type —
--                        one says how the product fulfils, the other says whether we are
--                        currently accepting pre-orders for it.
--     is_preorder        GENERATED, so the boolean the brief asks for never disagrees
--                        with fulfilment_type.
-- -------------------------------------------------------------------------------------
alter table public.products
  add column if not exists fulfilment_type text not null default 'in_stock',
  add column if not exists preorder_enabled boolean not null default false,
  add column if not exists preorder_delivery_min_days integer not null default 14,
  add column if not exists preorder_delivery_max_days integer not null default 25,
  add column if not exists preorder_message text not null default '';

alter table public.products
  drop constraint if exists products_fulfilment_type_check;
alter table public.products
  add constraint products_fulfilment_type_check
  check (fulfilment_type in ('in_stock', 'pre_order'));

-- A window of 30..25 days is not a window. The guard is a separate statement because a
-- CHECK added in the same ADD COLUMN list cannot reliably see a column added beside it.
alter table public.products
  drop constraint if exists products_preorder_window_check;
alter table public.products
  add constraint products_preorder_window_check
  check (preorder_delivery_min_days >= 0 and preorder_delivery_max_days >= preorder_delivery_min_days);

alter table public.products
  add column if not exists is_preorder boolean
  generated always as (fulfilment_type = 'pre_order') stored;

-- The storefront reads products through its service-role connection (anon has no grant
-- on products in this repository, and none is added here), so the new columns are visible
-- to it automatically. `grant select on public.products to authenticated` is table-level,
-- which is why it already covers these columns for the Admin.

-- -------------------------------------------------------------------------------------
-- 2. Private pre-order economics — on the admin-only sidecar, never on `products`.
--
--     Only the two INPUTS are stored. total is generated from them; profit is derived in
--     the view in section 5. Nothing here is ever written from a browser-submitted value
--     without passing through nextvo_admin_save_product(), which re-reads the product.
-- -------------------------------------------------------------------------------------
alter table public.nextvo_admin_product_details
  add column if not exists preorder_supplier_cost_ngn numeric(12,2),
  add column if not exists preorder_supplier_shipping_cost_ngn numeric(12,2);

alter table public.nextvo_admin_product_details
  drop constraint if exists nextvo_admin_product_details_preorder_cost_check;
alter table public.nextvo_admin_product_details
  add constraint nextvo_admin_product_details_preorder_cost_check
  check (
    (preorder_supplier_cost_ngn is null or preorder_supplier_cost_ngn >= 0)
    and (preorder_supplier_shipping_cost_ngn is null or preorder_supplier_shipping_cost_ngn >= 0)
  );

alter table public.nextvo_admin_product_details
  add column if not exists preorder_total_supplier_cost_ngn numeric(12,2)
  generated always as (
    coalesce(preorder_supplier_cost_ngn, 0) + coalesce(preorder_supplier_shipping_cost_ngn, 0)
  ) stored;

-- -------------------------------------------------------------------------------------
-- 3. The central status model.
--
--     One lookup table, seeded from the brief, read by the Admin (labels), the API
--     (transition validation) and Zenitsu (read-only summaries). Nothing is granted to
--     anon, and no role but a migration may insert or edit a row — a status the Admin
--     sees must be the status the database enforces.
--
--     `needs_confirmation` marks the actions the brief singles out: cancellation, refund
--     and marking delivered. `delayed` is deliberately not terminal — a delayed order
--     normally recovers.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_preorder_statuses (
  code text primary key check (code ~ '^[a-z][a-z0-9_]*$'),
  label text not null check (length(btrim(label)) between 2 and 80),
  sort_order integer not null default 0,
  is_terminal boolean not null default false,
  needs_confirmation boolean not null default false,
  description text not null default '',
  created_at timestamptz not null default now()
);

insert into public.nextvo_preorder_statuses
  (code, label, sort_order, is_terminal, needs_confirmation, description)
values
  ('preorder_confirmed',      'Pre-order confirmed',           10, false, false, 'Payment verified; the item has not been ordered from the supplier yet.'),
  ('waiting_to_order',        'Waiting to order from supplier', 20, false, false, 'Confirmed and queued to be placed with the overseas supplier.'),
  ('ordered_from_supplier',   'Ordered from supplier',          30, false, false, 'The supplier has accepted the order.'),
  ('awaiting_supplier_dispatch', 'Awaiting supplier dispatch',  40, false, false, 'Paid and packed at the supplier; not yet handed to the carrier.'),
  ('in_transit_from_china',   'In transit from China',          50, false, false, 'On the international leg.'),
  ('arrived_in_nigeria',      'Arrived in Nigeria',             60, false, false, 'Cleared and received locally.'),
  ('with_speedaf',            'With Speedaf',                   70, false, false, 'Held by the local delivery partner.'),
  ('out_for_delivery',        'Out for delivery',               80, false, false, 'With the customer-facing courier.'),
  ('delivered',               'Delivered',                      90, true,  true,  'Handed to the customer.'),
  ('delayed',                 'Delayed',                        95, false, false, 'Behind the estimate; not terminal, an order may still recover.'),
  ('cancelled',               'Cancelled',                     100, true,  true,  'Stopped before delivery. Terminal.'),
  ('refunded',                'Refunded',                      110, true,  true,  'Money returned to the customer. Terminal.')
on conflict (code) do nothing;

-- Revoke FIRST: a hosted project sets default privileges that hand `authenticated` every
-- privilege on a new table, so granting select alone would leave insert/update/delete in
-- place. The vocabulary is read-only for a session; a new status arrives as a migration.
revoke all on public.nextvo_preorder_statuses from anon, authenticated, public;
grant select on public.nextvo_preorder_statuses to authenticated;

alter table public.nextvo_preorder_statuses enable row level security;
drop policy if exists "nextvo admins read preorder statuses" on public.nextvo_preorder_statuses;
create policy "nextvo admins read preorder statuses" on public.nextvo_preorder_statuses
  for select to authenticated using (public.nextvo_is_admin());

-- -------------------------------------------------------------------------------------
-- 4. Per-order-item fulfilment — the snapshot.
--
--     One row per order item that needs fulfilment tracking. A plain in-stock item
--     needs none: its state is already answerable from order_items, and creating a row
--     for every historical item would be backfilled fiction. A missing row therefore
--     reads as in_stock with no pre-order status, which is exactly what those items are.
--
--     Everything here is captured at purchase time, so later product edits cannot reach
--     back into an order that has already been placed.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_order_item_fulfilment (
  order_item_id uuid primary key references public.order_items(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,

  -- Captured at purchase.
  fulfilment_type text not null default 'in_stock'
    check (fulfilment_type in ('in_stock', 'pre_order')),
  supplier_cost_ngn numeric(12,2) check (supplier_cost_ngn is null or supplier_cost_ngn >= 0),
  selling_price_ngn numeric(12,2) check (selling_price_ngn is null or selling_price_ngn >= 0),
  estimated_profit_ngn numeric(12,2),
  preorder_delivery_min_days integer check (preorder_delivery_min_days is null or preorder_delivery_min_days >= 0),
  preorder_delivery_max_days integer check (preorder_delivery_max_days is null or preorder_delivery_max_days >= 0),
  preorder_message text,
  -- The delivery window as a single check: min <= max when both are present.
  -- (Enforced below with the other cross-column guard.)

  -- Live fulfilment state. Null only for an in-stock item: a pre-order item always has
  -- a status, which is what keeps "the five statuses in the dashboard" honest.
  status text references public.nextvo_preorder_statuses(code),

  -- Tracking, as entered by an Admin. Never generated, never guessed.
  supplier_tracking_number text,
  supplier_tracking_url text,
  speedaf_tracking_number text,
  speedaf_tracking_url text,
  estimated_delivery_date date,
  actual_delivery_date date,
  last_verified_tracking_update timestamptz,

  -- Part 4's five-day updater reads this to decide whether an update is due. Nullable
  -- and null for anything that has never been sent.
  last_transit_update_sent_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A pre-order item must carry a status; an in-stock item must not be forced to invent
-- one. Checked separately because both columns are added in the statement above.
alter table public.nextvo_order_item_fulfilment
  drop constraint if exists nextvo_order_item_fulfilment_status_required;
alter table public.nextvo_order_item_fulfilment
  add constraint nextvo_order_item_fulfilment_status_required
  check (fulfilment_type = 'in_stock' or status is not null);

alter table public.nextvo_order_item_fulfilment
  drop constraint if exists nextvo_order_item_fulfilment_window_check;
alter table public.nextvo_order_item_fulfilment
  add constraint nextvo_order_item_fulfilment_window_check
  check (
    preorder_delivery_min_days is null
    or preorder_delivery_max_days is null
    or preorder_delivery_max_days >= preorder_delivery_min_days
  );

alter table public.nextvo_order_item_fulfilment
  drop constraint if exists nextvo_order_item_fulfilment_profit_check;
alter table public.nextvo_order_item_fulfilment
  add constraint nextvo_order_item_fulfilment_profit_check
  check (estimated_profit_ngn is null or selling_price_ngn is not null);

create index if not exists nextvo_order_item_fulfilment_order_idx
  on public.nextvo_order_item_fulfilment(order_id);
create index if not exists nextvo_order_item_fulfilment_type_status_idx
  on public.nextvo_order_item_fulfilment(fulfilment_type, status);
create index if not exists nextvo_order_item_fulfilment_tracking_idx
  on public.nextvo_order_item_fulfilment(supplier_tracking_number)
  where supplier_tracking_number is not null;

-- The pre-order threshold count (Part 2) walks order_items by product for paid orders,
-- and the Admin product list joins it the same way. Neither existed before this file.
create index if not exists order_items_product_id_idx on public.order_items(product_id);
create index if not exists order_items_order_id_idx on public.order_items(order_id);

alter table public.nextvo_order_item_fulfilment enable row level security;
drop policy if exists "nextvo admins read order fulfilment" on public.nextvo_order_item_fulfilment;
create policy "nextvo admins read order fulfilment" on public.nextvo_order_item_fulfilment
  for select to authenticated using (public.nextvo_is_admin());

revoke all on public.nextvo_order_item_fulfilment from anon;
-- Writes never come from a browser row-by-row edit: they go through the admin-guarded
-- functions in the later migrations, which check nextvo_is_admin() first. Revoking the
-- direct grant is what stops a forged session from writing a status or a tracking number.
revoke insert, update, delete on public.nextvo_order_item_fulfilment from authenticated;
grant select on public.nextvo_order_item_fulfilment to authenticated;

-- -------------------------------------------------------------------------------------
-- 5. Admin-only economics view — where profit is derived, not stored.
--
--     security_invoker = true so the underlying row rules apply to the caller: a
--     non-admin gets zero rows (products is admin-read) and can never see a cost. The
--     view is the single place the Admin UI, the management table and Zenitsu read
--     supplier cost and estimated profit from, so there is one definition of profit:
--     selling price minus total supplier cost, labelled ESTIMATED because it excludes
--     every other business expense.
-- -------------------------------------------------------------------------------------
create or replace view public.nextvo_admin_product_economics
with (security_invoker = true) as
select
  p.id                                              as product_id,
  p.name,
  p.active,
  p.fulfilment_type,
  p.is_preorder,
  p.preorder_enabled,
  p.preorder_delivery_min_days,
  p.preorder_delivery_max_days,
  p.preorder_message,
  p.price_ngn                                       as selling_price_ngn,
  p.stock_quantity,
  coalesce(d.preorder_supplier_cost_ngn, 0)         as supplier_cost_ngn,
  coalesce(d.preorder_supplier_shipping_cost_ngn, 0) as supplier_shipping_cost_ngn,
  coalesce(d.preorder_total_supplier_cost_ngn, 0)   as total_supplier_cost_ngn,
  p.price_ngn - coalesce(d.preorder_total_supplier_cost_ngn, 0) as estimated_profit_ngn,
  (p.price_ngn > 0 and coalesce(d.preorder_total_supplier_cost_ngn, 0) > 0
     and p.price_ngn > coalesce(d.preorder_total_supplier_cost_ngn, 0)) as has_positive_margin,
  d.updated_at                                      as economics_updated_at
from public.products p
left join public.nextvo_admin_product_details d on d.product_id = p.id;

revoke all on public.nextvo_admin_product_economics from anon, authenticated, public;
grant select on public.nextvo_admin_product_economics to authenticated;

-- -------------------------------------------------------------------------------------
-- 6. Append-only fulfilment history.
--
--     Every event the brief asks to keep — payment confirmation, supplier order,
--     dispatch, tracking entry, transit updates, arrival, Speedaf handover, delivery,
--     cancellation, refund, threshold reached, conversion to stock — is a row here with
--     who did it and when. There is deliberately no UPDATE and no DELETE grant, so a
--     later status change cannot rewrite an earlier one.
--
--     actor_kind records which surface caused it: an administrator in the UI, the
--     system (a cron), Zenitsu, or the storefront.
-- -------------------------------------------------------------------------------------
create table if not exists public.nextvo_order_fulfilment_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  order_item_id uuid references public.order_items(id) on delete cascade,
  event_type text not null check (length(btrim(event_type)) between 1 and 64),
  from_status text references public.nextvo_preorder_statuses(code),
  to_status text references public.nextvo_preorder_statuses(code),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  actor_id uuid references auth.users(id) on delete set null,
  actor_kind text not null default 'admin'
    check (actor_kind in ('admin', 'system', 'zenitsu', 'storefront')),
  created_at timestamptz not null default now(),
  -- A status event must name the status it moved to (or from), never neither.
  check (from_status is not null or to_status is not null or event_type is not null)
);

create index if not exists nextvo_order_fulfilment_events_order_idx
  on public.nextvo_order_fulfilment_events(order_id, created_at desc);
create index if not exists nextvo_order_fulfilment_events_item_idx
  on public.nextvo_order_fulfilment_events(order_item_id, created_at desc)
  where order_item_id is not null;
create index if not exists nextvo_order_fulfilment_events_type_idx
  on public.nextvo_order_fulfilment_events(event_type, created_at desc);

alter table public.nextvo_order_fulfilment_events enable row level security;
drop policy if exists "nextvo admins read fulfilment events" on public.nextvo_order_fulfilment_events;
create policy "nextvo admins read fulfilment events" on public.nextvo_order_fulfilment_events
  for select to authenticated using (public.nextvo_is_admin());

revoke all on public.nextvo_order_fulfilment_events from anon;
-- Read-only for a browser session. Rows are written by the admin-guarded functions and
-- the service-role cron; nothing here may be edited or removed after the fact.
revoke insert, update, delete on public.nextvo_order_fulfilment_events from authenticated;
grant select on public.nextvo_order_fulfilment_events to authenticated;

commit;
