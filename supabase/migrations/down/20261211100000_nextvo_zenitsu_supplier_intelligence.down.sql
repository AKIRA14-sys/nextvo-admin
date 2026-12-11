-- =====================================================================================
-- Rollback for 20261211100000_nextvo_zenitsu_supplier_intelligence.sql
--
-- Not applied by Supabase (it lives outside the migrations directory). Run it only when
-- the supplier-intelligence feature is being removed on purpose. It drops the objects the
-- migration created, in reverse dependency order, and touches nothing else: no catalogue
-- table, no conversation, no approval, no call.
--
-- Verified by tests/sql/db-supplier-intelligence.test.ts, which applies the migrations,
-- executes this file, and asserts the objects are gone before re-applying.
-- =====================================================================================

begin;

drop policy if exists "nextvo admins update crawler runs" on public.nextvo_crawler_runs;
drop policy if exists "nextvo admins record crawler runs" on public.nextvo_crawler_runs;
drop policy if exists "nextvo admins read crawler runs" on public.nextvo_crawler_runs;
drop policy if exists "nextvo admins manage import reviews" on public.nextvo_product_import_reviews;
drop policy if exists "nextvo admins manage product matches" on public.nextvo_product_matches;
drop policy if exists "nextvo admins manage product research" on public.nextvo_product_research;
drop policy if exists "nextvo admins manage supplier products" on public.nextvo_supplier_products;
drop policy if exists "nextvo admins manage suppliers" on public.nextvo_suppliers;
drop policy if exists "nextvo admins manage supplier sources" on public.nextvo_supplier_sources;

drop function if exists public.nextvo_crawler_rate_allow(text, integer, integer);

drop table if exists public.nextvo_crawler_runs;
drop table if exists public.nextvo_product_import_reviews;
drop table if exists public.nextvo_product_matches;
drop table if exists public.nextvo_product_research;
drop table if exists public.nextvo_supplier_products;
drop table if exists public.nextvo_suppliers;
drop table if exists public.nextvo_supplier_sources;

commit;
