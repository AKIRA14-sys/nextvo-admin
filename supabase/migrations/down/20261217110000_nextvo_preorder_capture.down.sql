-- Reverse 20261217110000_nextvo_preorder_capture.sql.
--
-- Removes the two triggers and their functions, the counts view, the pre-order settings
-- row and the configuration writer, then restores Part 1's stricter status rule.
--
-- The restore of `nextvo_order_item_fulfilment_status_required` is intentionally strict:
-- if any pre-order row is still waiting for payment verification (status IS NULL), this
-- statement fails rather than silently dropping the rule that says a pre-order item must
-- have one. Resolve those rows first — that is the honest order of operations.

begin;

drop trigger if exists nextvo_mark_preorder_confirmed_trg on public.nextvo_verified_payments;
drop function if exists public.nextvo_mark_preorder_confirmed();

drop trigger if exists nextvo_capture_preorder_fulfilment_trg on public.order_items;
drop function if exists public.nextvo_capture_preorder_fulfilment();

drop function if exists public.nextvo_admin_save_product_preorder(uuid, jsonb);
drop function if exists public.nextvo_admin_convert_preorder_to_stock(uuid, integer);

drop view if exists public.nextvo_preorder_product_counts;

delete from public.nextvo_store_settings where key = 'preorder';

alter table public.nextvo_order_item_fulfilment
  drop constraint if exists nextvo_order_item_fulfilment_status_required;
alter table public.nextvo_order_item_fulfilment
  add constraint nextvo_order_item_fulfilment_status_required
  check (fulfilment_type = 'in_stock' or status is not null);

commit;
