-- Reverse 20261217100000_nextvo_preorder_foundation.sql.
--
-- Drops only what this file created: the three new sidecar tables, the admin economics
-- view, and the columns it added to products and nextvo_admin_product_details.
--
-- Read this before running it: the fulfilment snapshot and the event log hold real
-- order history (tracking numbers, statuses, who changed what). Reversing this migration
-- destroys that history, which is why it is a manual, owner-approved action and never
-- something the application runs.

begin;

drop view if exists public.nextvo_admin_product_economics;

drop table if exists public.nextvo_order_fulfilment_events;
drop table if exists public.nextvo_order_item_fulfilment;
drop table if exists public.nextvo_preorder_statuses;

-- Generated first: is_preorder depends on fulfilment_type, and the total depends on the
-- two cost inputs. Dropping a dependency before its source fails, so the order matters.
alter table public.products
  drop column if exists is_preorder,
  drop column if exists preorder_message,
  drop column if exists preorder_delivery_max_days,
  drop column if exists preorder_delivery_min_days,
  drop column if exists preorder_enabled,
  drop column if exists fulfilment_type;

alter table public.nextvo_admin_product_details
  drop column if exists preorder_total_supplier_cost_ngn,
  drop column if exists preorder_supplier_shipping_cost_ngn,
  drop column if exists preorder_supplier_cost_ngn;

alter table public.products drop constraint if exists products_preorder_window_check;
alter table public.products drop constraint if exists products_fulfilment_type_check;

commit;
