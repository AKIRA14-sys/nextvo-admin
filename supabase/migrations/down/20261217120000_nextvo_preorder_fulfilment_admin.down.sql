-- =====================================================================================
-- DOWN for 20261217120000_nextvo_preorder_fulfilment_admin.sql (Part 3).
--
-- Removes only what Part 3 added: the two guarded writer functions and the transition
-- matrix they consult. The fulfilment snapshots, their columns and the event history are
-- Part 1's and stay — rolling Part 3 back must not erase recorded order history.
--
-- Order of operations: functions first (they reference the table), then the table.
-- =====================================================================================

begin;

drop function if exists public.nextvo_admin_save_tracking(uuid, jsonb);
drop function if exists public.nextvo_admin_set_fulfilment_status(uuid, text, text, boolean);
drop table if exists public.nextvo_preorder_status_transitions;
-- The total-order column this migration added to the history log.
alter table public.nextvo_order_fulfilment_events drop column if exists seq;

commit;
