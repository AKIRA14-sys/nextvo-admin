-- Chat turn idempotency (Zenitsu master brief §1.9).
--
-- The admin chat screen retries a failed send by re-posting the same message. Before
-- this column, a retry whose first request had actually reached the server appended
-- the owner's message a SECOND time and paid for a second answer. The screen now
-- generates one uuid per send and reuses it verbatim on every retry; the unique index
-- below is what makes "the same send, twice" a detectable event instead of a
-- duplicate row.
--
-- Scope of the key: (conversation_id, client_message_id). Keys are client-generated
-- uuids, so in practice a key appears once; the per-conversation index keeps the
-- constraint exactly as narrow as the deduplication unit. The partial (WHERE ... IS
-- NOT NULL) keeps every pre-existing and unkeyed row out of the index's way — this is
-- purely additive.

alter table public.nextvo_zenitsu_messages
  add column if not exists client_message_id uuid;

create unique index if not exists nextvo_zenitsu_messages_client_key_idx
  on public.nextvo_zenitsu_messages (conversation_id, client_message_id)
  where client_message_id is not null;

comment on column public.nextvo_zenitsu_messages.client_message_id is
  'Client-generated uuid for one logical send, reused on retry so a network retry cannot duplicate the message.';
