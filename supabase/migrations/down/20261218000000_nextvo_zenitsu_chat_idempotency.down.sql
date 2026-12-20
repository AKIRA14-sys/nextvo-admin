-- Down for 20261218000000_nextvo_zenitsu_chat_idempotency.sql.
--
-- Dropping the column drops the partial unique index with it; the explicit index drop
-- first keeps the order obvious for anyone reading the file rather than the catalog.

drop index if exists public.nextvo_zenitsu_messages_client_key_idx;

alter table public.nextvo_zenitsu_messages
  drop column if exists client_message_id;
