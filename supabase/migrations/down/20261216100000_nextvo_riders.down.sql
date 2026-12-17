-- Reverse 20261216100000_nextvo_riders.sql.
--
-- Drops only the two tables this migration created. Orders (and the existing
-- rider_name / rider_phone columns the packing slip reads) are untouched, so no
-- business data is lost beyond the delivery timeline itself.

begin;

drop table if exists public.nextvo_delivery_events;
drop table if exists public.nextvo_riders;

commit;
