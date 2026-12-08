# ZENITSU — migration handoff

**Nothing in this document has been applied to production.** Every file below was
executed locally against PGlite (real Postgres compiled to WASM) to prove it applies and
behaves as described, and that is all it proves. Applying them to Supabase is your
decision, in the order given, after reading them.

How the local verification works: `tests/sql/harness.ts` creates a database, applies the
Supabase shim, `supabase/admin-setup.sql`, then every file in `supabase/migrations/` in
filename order. `tests/sql/db-step*.test.ts` then exercise real rows through the real
RLS policies and triggers. Run it with `npm test`; the SQL suites are part of that.

What the harness cannot prove, and why it is stated as a limitation rather than hidden:
PGlite is Postgres, not Supabase. Storage, Realtime, `auth.users` triggers, the GoTrue
session layer, and PostgREST's exact error shapes are all shimmed or absent. Anything
that depends on the Supabase platform rather than the database is covered by the
application tests instead, not by these.

---

## Apply order

| #   | File                                               | Stage | Kind                   |
| --- | -------------------------------------------------- | ----- | ---------------------- |
| 1   | `20261207090000_nextvo_zenitsu_history_memory.sql` | 1     | additive               |
| 2   | `20261207120000_nextvo_bi_revenue_accuracy.sql`    | 2     | additive + one replace |

Everything earlier than these is already in `main` and should already be applied. These
two files assume the schema as it stands after `20261206140000_nextvo_zenitsu_agent.sql`.

---

## Stage 1 — `20261207090000_nextvo_zenitsu_history_memory.sql`

Permanent conversation history and memory. Additive only: no table, column, row or policy
is removed.

### Tables

**`public.nextvo_zenitsu_conversations`** — added columns:

| Column            | Type          | Purpose                                                      |
| ----------------- | ------------- | ------------------------------------------------------------ |
| `archived_at`     | `timestamptz` | Archiving is a timestamp, not a delete. `null` means active. |
| `last_message_at` | `timestamptz` | Sort key for the history sidebar.                            |
| `message_count`   | `integer`     | Shown in the list; maintained by trigger, backfilled once.   |

**`public.nextvo_zenitsu_messages`** — added columns:

| Column          | Type       | Purpose                                                            |
| --------------- | ---------- | ------------------------------------------------------------------ |
| `search_vector` | `tsvector` | Generated, `to_tsvector('simple', content)`. Backs content search. |

**`public.nextvo_zenitsu_memories`** — new table. Admin-scoped memory that is
deliberately separate from conversation turns, with four owner-stated kinds only. There is
no `model_inference` kind: the assistant cannot decide something is a lasting fact about
the business and promote it to memory on its own.

### Indexes

- `nextvo_zenitsu_conversations_admin_recent_idx` on `(admin_id, last_message_at desc)`
  — the sidebar's default query.
- `nextvo_zenitsu_messages_search_idx` — GIN on `search_vector`.
- `nextvo_zenitsu_messages_conversation_id_idx` — paging by `(conversation_id, id desc)`.

### Functions and their guard

Every one re-checks `nextvo_is_admin()` **and** `admin_id = auth.uid()` internally, so a
caller cannot reach another admin's data by editing arguments. They are `security invoker`
and pin `search_path`.

| Function                                               | What it does                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| `nextvo_zenitsu_list_conversations(archived, q, n, o)` | Paged sidebar list with message-count and snippet search.            |
| `nextvo_zenitsu_get_messages(id, n, before)`           | Backwards paging; `before` is a message id, not an offset.           |
| `nextvo_zenitsu_rename_conversation(id, title)`        | Trimmed, non-empty title; returns the stored value.                  |
| `nextvo_zenitsu_archive_conversation(id, archived)`    | Sets or clears `archived_at`. Nothing is deleted.                    |
| `nextvo_zenitsu_delete_conversation(id, title)`        | Permanent delete, requires the exact title. **Not wired to any UI.** |
| `nextvo_zenitsu_export_conversation(id)`               | One conversation as JSON.                                            |
| `nextvo_zenitsu_export_all()`                          | This admin's conversations as JSON.                                  |

### Triggers

`nextvo_zenitsu_touch_conversation` on `nextvo_zenitsu_messages` maintains
`message_count` and `last_message_at`, so a conversation inserted directly by a future
code path cannot leave the counters stale.

### Policies

`nextvo_zenitsu_memories`: admin-only for select/insert/update/delete, matched on
`admin_id = auth.uid()`. `anon` has no grant. The UPDATE grant is column-scoped to
`content`, `confidence`, `superseded_by`, `updated_at` — a memory cannot be reassigned to
another admin or have its `kind` rewritten.

### Verification

```sql
-- Both counters exist and are consistent with the messages table.
select c.id, c.message_count, count(m.id) as actual
from public.nextvo_zenitsu_conversations c
left join public.nextvo_zenitsu_messages m on m.conversation_id = c.id
group by c.id, c.message_count
having c.message_count <> count(m.id);
-- Expect zero rows.

-- Memory kinds are the four permitted ones only.
select distinct kind from public.nextvo_zenitsu_memories;
-- Expect a subset of: preference, decision, business_note, correction.

-- No client can reach another admin's conversation (run as an authenticated admin).
select public.nextvo_zenitsu_get_messages(
  (select id from public.nextvo_zenitsu_conversations where admin_id <> auth.uid() limit 1), 10, null);
-- Expect: ERROR: That conversation does not exist.
```

### Rollback

Commented at the end of the file. Dropping `nextvo_zenitsu_memories` loses memory rows;
that is the only data-bearing object in this migration.

---

## Stage 2 — `20261207120000_nextvo_bi_revenue_accuracy.sql`

Additive and corrective. No table, column, row or policy changes; no data is touched.

### What changes

**`nextvo_admin_verified_revenue_by_day`** — replaced in place with the same signature, so
no caller changes and no grant is lost. The group-by changes from a UTC date to a Lagos
date:

```sql
-- before
group by (p.verified_at at time zone 'UTC')::date
-- after
group by (p.verified_at at time zone 'Africa/Lagos')::date
```

Why it matters: Lagos is UTC+1 and observes no DST. Every payment settled between 23:00
and 23:59 UTC was being counted on the previous day, so the dashboard's daily chart could
disagree with its own period total. A test settles a payment at `2026-12-04T23:30:00Z` and
asserts it appears on `2026-12-05`.

**`nextvo_admin_revenue_split(p_start, p_end)`** — new. Returns one row:

| Column                   | Source                                                     | Is it revenue?         |
| ------------------------ | ---------------------------------------------------------- | ---------------------- |
| `verified_ngn`           | `nextvo_verified_payments` where status verified           | **Yes — the only one** |
| `verified_payment_count` | same                                                       | —                      |
| `pending_ngn`            | same, status pending                                       | No                     |
| `failed_ngn`             | same, status failed                                        | No                     |
| `refunded_ngn`           | same, status refunded                                      | No                     |
| `order_value_ngn`        | `orders.total_amount_ngn` placed in period                 | No — ordered, not paid |
| `order_count`            | orders placed, excluding cancelled                         | —                      |
| `outstanding_ngn`        | `orders.balance_due_ngn` placed in period                  | No — still owed        |
| `cod_orders_awaiting`    | orders with a cash-on-delivery ledger row not yet verified | No                     |

A non-admin gets `Administrator access required`. `anon` has no execute grant.

### Verification

```sql
-- 1. Both functions exist with the expected signatures.
select proname, pg_get_function_identity_arguments(oid) as args
from pg_proc
where proname in ('nextvo_admin_verified_revenue_by_day','nextvo_admin_revenue_split');

-- 2. The daily figures add up to the period total.
with s as (select '2026-12-01T00:00:00Z'::timestamptz a, '2026-12-20T00:00:00Z'::timestamptz b)
select (select sum(revenue_ngn) from public.nextvo_admin_verified_revenue_by_day(s.a, s.b)) as days,
       public.nextvo_admin_verified_revenue(s.a, s.b) as total
from s;
-- Expect days = total.

-- 3. Only verified money counts. With a pending payment present, verified must not move.
select * from public.nextvo_admin_revenue_split('2026-12-01T00:00:00Z','2026-12-20T00:00:00Z');
```

### Rollback

Commented in the file. `drop function public.nextvo_admin_revenue_split(...)` loses
nothing; to undo the bucket fix, re-apply the previous body from
`supabase/admin-setup.sql` lines 464–480.

---

## Known schema limitation found while testing

`nextvo_verified_payments` has the constraint
`(status = 'verified') = (verified_at is not null)`. A refunded payment therefore **cannot
record when it was originally verified** — setting `verified_at` on a `refunded` row
violates the constraint. Refunds are currently windowed by `created_at` instead.

This is not worked around in code, because relaxing the constraint is a schema decision
that changes what "verified_at" means. If refunds should report the day the money first
arrived, the change is a widened constraint such as
`status in ('verified','refunded') = (verified_at is not null)` plus a `refunded_at`
column, and it should be reviewed rather than slipped in.

---

## What is deliberately not in these files

- No `drop table`, `drop column` or `delete` of any kind.
- No policy loosened, and no table made readable by `anon`.
- No service-role key, credential or environment value.
- No backfill that rewrites existing financial records. The `message_count` backfill in
  Stage 1 only recomputes a cache from rows that are already there.
