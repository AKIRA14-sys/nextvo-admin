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

| #   | File                                                      | Stage | Kind                              |
| --- | --------------------------------------------------------- | ----- | --------------------------------- |
| 1   | `20261207090000_nextvo_zenitsu_history_memory.sql`        | 1     | additive                          |
| 2   | `20261207120000_nextvo_bi_revenue_accuracy.sql`           | 2     | additive + one replace            |
| 3   | `20261207180000_nextvo_zenitsu_execution_audit.sql`       | 3     | additive + one replace            |
| 4   | `20261207210000_nextvo_zenitsu_notifications.sql`         | 4     | additive                          |
| 5   | `20261207230000_nextvo_zenitsu_calls.sql`                 | 6     | additive + one amend              |
| 6   | `20261207233000_nextvo_call_history_security.sql`         | 8     | additive                          |
| 7   | `20261208090000_nextvo_zenitsu_product_event_calls.sql`   | 10    | additive + one widen              |
| 8   | `20261209090000_nextvo_publication_capture_fix.sql`       | fix   | replaces trigger + 2 fns; adds 3  |
| 9   | `20261211100000_nextvo_zenitsu_supplier_intelligence.sql` | 15    | additive                          |
| 10  | `20261211140000_nextvo_zenitsu_knowledge.sql`             | 17    | additive                          |
| 11  | `20261215100000_nextvo_zenitsu_mobile.sql`                | 16    | additive + two widens + 1 replace |
| 12  | `20261218000000_nextvo_zenitsu_chat_idempotency.sql`      | 18    | additive                          |

Everything earlier than these is already in `main` and should already be applied. These
ten files assume the schema as it stands after `20261206140000_nextvo_zenitsu_agent.sql`,
and each assumes the one before it.

**File 8 fixes file 7 and must be applied after it.** File 7's trigger was
`before update of active`, which never fires when a product is inserted already active —
and that is exactly how the product editor creates one. It also required `auth.uid()`,
which is null for every service-role write. File 8 replaces that trigger and the capture
function, removes the quiet window from the `product_published` rule, and changes dispatch
so `dispatched` is written only after the call row exists. It is additive and idempotent:
no row is rewritten, no column dropped. **Without file 8, publishing a new product
produces no call at all.** Its header lists verification queries and rollback.

**One amendment, not a rewrite.** File 5 (`calls`) and file 6 (`call_history_security`)
are separate because the second was written after the first had been tested and the tests
found a real gap. If neither is applied yet, apply both in order; if file 5 was already
applied, file 6 still applies cleanly and adds only functions and an index. The
column-scoping of the `nextvo_call_sessions` grant is in file 5, so re-run that grant
statement if you applied 5 before this note existed.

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

## Stage 3 — `20261207180000_nextvo_zenitsu_execution_audit.sql`

Approval-then-execution, with the audit trail that makes it worth anything.

**What it adds, and why each piece exists**

| Object                                                                      | Purpose                                                                                                                                                               |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nextvo_action_requests`                                                    | A proposal and its lifecycle: `pending` → `approved` → `executing` → `executed`, or `rejected` / `failed` / `expired`. Additive; no earlier table is touched.         |
| `nextvo_action_audit`                                                       | Append-only. One row per transition, including who caused it and from where. UPDATE and DELETE are revoked, so history cannot be edited after the fact.               |
| `nextvo_action_kinds` (table)                                               | Which actions exist and whether each is low-risk. Data, not code, so a new action does not need a migration.                                                          |
| `nextvo_request_action(uuid,text,jsonb)`                                    | Creates a request. The _server_ decides the risk level; the caller cannot offer a risk of its own.                                                                    |
| `nextvo_approve_action(uuid)` / `nextvo_reject_action(uuid,text)`           | The human gate. Sets `decided_by = auth.uid()` and `decided_at`, which the audit trail then depends on.                                                               |
| `nextvo_claim_action(uuid)`                                                 | Takes an approved request for execution. Atomic, so two workers cannot both win — the update is guarded on the current status and returns the row only to one caller. |
| `nextvo_complete_action(uuid,text,jsonb)` / `nextvo_fail_action(uuid,text)` | Records the outcome. Failure is a first-class, recorded end state, not a swallowed exception.                                                                         |
| `nextvo_expire_actions()`                                                   | Approved requests that go stale. An approval is consent for a moment, not forever.                                                                                    |
| `nextvo_action_summary()`                                                   | Counts by status for the approval page.                                                                                                                               |

**The permission model, stated precisely**

- The AI can create a request. It cannot approve one. There is no function that approves
  on behalf of a token, and `nextvo_approve_action` requires `auth.uid()` to be a real
  admin session — a service-role connection has no `auth.uid()` and so cannot sign off.
- Sensitive kinds default to requiring approval because the default when a kind is unknown
  is `requires_approval = true`; a missing row fails closed.
- Execution is claim-then-complete, so a crash mid-execution leaves a request visibly
  `executing` rather than silently `executed`.

**Destructive?** No drops. The "one replace" is `nextvo_is_admin()`, unchanged in behaviour,
extended so the check has a single definition.

**Verify after applying**

```sql
-- the audit table must be append-only for everyone, including the admin
select has_table_privilege('authenticated', 'public.nextvo_action_audit', 'update');  -- expect false
-- an unapproved request cannot be claimed
select public.nextvo_claim_action('<pending-id>');  -- expect: not approved
```

---

## Stage 4 — `20261207210000_nextvo_zenitsu_notifications.sql`

Notification rules, and the gates that decide whether a message is actually sent.

**What it adds**

| Object                                       | Purpose                                                                                                                                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nextvo_notification_rules`                  | Per-admin rules: which event, which channel, quiet hours, daily cap, minimum gap.                                                                                                                                                       |
| `nextvo_notification_log`                    | **Already existed** in `admin-setup.sql`; this migration alters it rather than creating it, which is why it does not fail on a database that has `admin-setup.sql` applied. Columns added: `rule_id`, `suppressed_reason`, `dedup_key`. |
| `nextvo_should_notify(uuid,text)`            | The gate. Returns allow or a named suppression reason. Fails closed: no rule means no send.                                                                                                                                             |
| `nextvo_record_notification(uuid,text,text)` | Logs a decision, sent or suppressed. Suppression is recorded, so "why did I not get that alert" is answerable.                                                                                                                          |
| `nextvo_notification_quiet_now(uuid)`        | Quiet-hours check in `Africa/Lagos`, not UTC.                                                                                                                                                                                           |

**Gate order** (evaluated in this sequence, first refusal wins): disabled → duplicate
(`dedup_key`) → quiet hours → daily cap → minimum gap. Every refusal is logged with its
reason, because a silent non-send is indistinguishable from a bug.

**Destructive?** No. It adds columns to an existing table, all nullable.

**Verify after applying**

```sql
select * from public.nextvo_should_notify('<rule-id>', 'dedup-test');  -- allow, then suppressed as duplicate
select suppressed_reason, count(*) from public.nextvo_notification_log group by 1;
```

---

## Stage 6 — `20261207230000_nextvo_zenitsu_calls.sql`

Call sessions and their transcripts.

**What it adds**

| Object                                              | Purpose                                                                                                                                                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nextvo_call_sessions`                              | One row per call: `status` (`connecting`/`active`/`ended`/`failed`), `transport` (`browser` is the only value), `ended_reason` (`owner`/`timeout`/`error`/`network`), `note`.                                           |
| `nextvo_call_turns`                                 | The transcript. `bigint` identity id, a gap-free `seq` per session assigned by the database, `content` 1..8000 chars, and **`origin`**: `browser`, `typed` or `server`. Append-only.                                    |
| `nextvo_call_start(uuid)`                           | Starts a call. Refuses a second live call for the same admin. A conversation id belonging to someone else is stored as null rather than rejected, so a bad argument cannot confirm another admin's conversation exists. |
| `nextvo_call_end(uuid,text)`                        | Idempotent. Keeps the first reason. A call still `connecting` ends as `failed`, because that is what happened.                                                                                                          |
| `nextvo_call_add_turn(uuid,text,text,text,numeric)` | Appends a turn; the database assigns `seq`; flips `connecting` → `active`.                                                                                                                                              |
| `nextvo_call_transcript(uuid)`                      | Reads one call's turns, ownership-scoped.                                                                                                                                                                               |

**`origin` is the important column.** It records how each line came to exist, because
those are not the same claim: `browser` is what the browser's speech recognition produced,
`typed` is what the owner typed, and `server` is Zenitsu's own generated answer. Only
`server` is privileged, and it is accepted **only** from `auth.role() = 'service_role'`.
A signed-in client may write `browser` or `typed` and nothing else. Without that
distinction a transcript could not be trusted to say which words a human actually spoke.

**Single live call, enforced by the database.** A partial unique index on
`(admin_id) where ended_at is null` — so two tabs, or a retried request, cannot produce two
concurrent calls that both bill turns.

**Destructive?** No.

**Verify after applying**

```sql
-- a client may not mint a server-origin turn
select public.nextvo_call_add_turn('<session>', 'zenitsu', 'fake answer', 'server', 1);
-- expect: refused (origin 'server' is service-role only)

-- turns are permanent
update public.nextvo_call_turns set content = 'edited' where session_id = '<session>';
-- expect: permission denied
```

---

## Stage 8 — `20261207233000_nextvo_call_history_security.sql`

History, cleanup and export. Read-mostly: three functions and one index.

| Object                                       | Purpose                                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nextvo_call_history(query, limit, offset)`  | Paged, newest first, searchable across the note **and the transcript** — "which call did we discuss the blender supplier" is the question, and calls have no titles. Returns turn count and opening line. Capped at 100 rows.                                            |
| `nextvo_call_sweep_abandoned(grace_minutes)` | A crashed browser leaves a session open, and the single-live-call rule then blocks that admin permanently. Anything still open past the grace period is closed: `failed` if it never went live, `ended` if it did, reason `timeout`. Never touches another admin's rows. |
| `nextvo_call_export(id)`                     | Returns the call and its turns as JSON, with provenance notes embedded so the file explains itself after it leaves the UI. Another admin's id and a nonexistent one produce the same "That call does not exist."                                                         |

**A security defect this stage found and fixed.** The Stage 6 grant was
`update on nextvo_call_sessions` — table-wide. Any signed-in admin could therefore rewrite
`started_at`, `admin_id` or `status` on their own rows: falsify when a call happened, who
made it, and whether it finished. A record you can rewrite is not a record. The grant in
file 5 is now column-scoped to `note`, the only human-authored field. If file 5 was applied
before this correction, run:

```sql
revoke update on public.nextvo_call_sessions from authenticated;
grant update (note) on public.nextvo_call_sessions to authenticated;
```

**Destructive?** No.

**Verify after applying**

```sql
select count(*) from public.nextvo_call_history(null, 100, 0);   -- only your own calls
update public.nextvo_call_sessions set status = 'ended' where id = '<id>';
-- expect: permission denied for table nextvo_call_sessions
select public.nextvo_call_export('<someone-elses-id>');          -- expect: That call does not exist.
```

---

## Stage 10 — `20261208090000_nextvo_zenitsu_product_event_calls.sql`

Event-triggered calls: a product is published, so Zenitsu rings the owner. This is the
first time the system initiates a call rather than answering one.

**What it adds**

| Object                                                                   | Purpose                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nextvo_capture_product_publication()` + trigger on `products`           | Writes an event **inside the publisher's transaction** when `active` goes false→true. Rolled-back publications leave no event; every publication path is covered without any of them knowing this exists.                   |
| `nextvo_zenitsu_events`                                                  | The outbox: one row per event, with its own processing state (`pending`/`dispatched`/`suppressed`/`no_recipient`/`failed`), attempt count, error, and the call it produced.                                                 |
| `nextvo_zenitsu_call_preferences`                                        | Per-owner switches: `event_calls_enabled`, `ringtone_enabled`, `max_calls_per_day` (default 3), `ring_seconds` (default 45).                                                                                                |
| `nextvo_dispatch_event_call(uuid)`                                       | **service_role only.** Claims the event atomically, checks preferences, runs the existing `nextvo_notification_gate`, applies the per-owner ceiling, defers if a call is already ringing, then creates a `ringing` session. |
| `nextvo_call_answer` / `nextvo_call_decline` / `nextvo_call_mark_missed` | The three transitions, each enforcing who may make them and from which state. Answering writes the opening line as transcript turn 1 with `origin='server'`.                                                                |
| `nextvo_incoming_calls` (view)                                           | `security_invoker`, so it inherits RLS. What the browser polls.                                                                                                                                                             |

**One constraint widened, nothing removed.** `nextvo_call_sessions.status` previously
allowed `connecting/active/ended/failed` — states that assume someone already answered. An
unanswered ring needs `ringing`, and its outcomes need `declined` and `missed`. The
constraint is dropped and recreated with the wider set; every value that was valid before
is still valid. Columns added: `direction`, `event_id`, `ring_reason`, `opening_message`,
`ring_expires_at`. All nullable or defaulted.

**Why the trigger rather than a webhook.** Supabase database webhooks fire outside the
transaction and need a public endpoint plus a shared secret. Both reintroduce the
inconsistency the outbox exists to prevent: an event for a publication that later rolled
back, or a lost event with no record. The trigger costs one indexed partial scan.

**Destructive?** No. No drop table, no drop column, no delete. The only `drop` is
`drop constraint if exists` followed immediately by the widened `add constraint`, which is
the standard way to widen a check in Postgres.

**Verify after applying**

```sql
-- publishing creates exactly one event
select count(*) from public.nextvo_zenitsu_events where product_id = '<id>';  -- expect 1

-- a rolled-back publish leaves none
begin; select public.nextvo_admin_set_product_status('<id>','published'); rollback;
select count(*) from public.nextvo_zenitsu_events where product_id = '<id>';  -- expect unchanged

-- a browser cannot dispatch
select public.nextvo_dispatch_event_call('<event>');  -- expect: Service role required

-- a browser cannot fabricate an event
insert into public.nextvo_zenitsu_events (event_type, dedup_key) values ('product.published','x');
-- expect: permission denied
```

**Operational note.** There are two things that drain the queue, and only one of them can
ring you.

The owner's browser does the real work: while the dashboard is open it drains the queue on a
short interval and is the only thing that can actually ring. If it is not open when a product
is published, the event waits — and after 30 minutes the dispatcher suppresses it as stale
rather than ringing about old news. A website cannot wake a closed browser without
service-worker push, which this does not implement.

The cron is a **reconciler, not a delivery path**, and it runs **once a day**. This project is
on Vercel's Hobby plan, where the minimum cron interval is once per day: an expression like
`*/5 * * * *` is rejected during deployment (not at build), taking the whole deploy down with
it. That happened — `main` stopped deploying at Stage 10 for exactly this reason. At a daily
cadence, every event the cron sees is already older than the 30-minute freshness window, so it
is marked `suppressed`/`stale`; what the run still earns is the sweep, which closes out rings
that expired while nobody was watching so a call cannot sit at `ringing` in the history
forever. If real event-triggered delivery is needed later, that is a Pro plan (per-minute
crons) or a persistent server — not something a daily cron can be made to do.

---

## Stage 15 — `20261211100000_nextvo_zenitsu_supplier_intelligence.sql`

Supplier discovery, web research, matching, import review and crawler activity. Additive
only: seven new tables, one new function, admin-only policies, and two idempotent seed
rows in `nextvo_supplier_sources` (`ebizan`, `international`) that never overwrite an
owner's configuration.

| Table                           | Holds                                                                                              |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `nextvo_supplier_sources`       | Non-secret source configuration. API keys live in the environment, never here.                     |
| `nextvo_suppliers`              | Sellers, keyed uniquely by `(source_platform, source_key)`.                                        |
| `nextvo_supplier_products`      | Listings, same unique key, so a re-crawl updates instead of duplicating.                           |
| `nextvo_product_research`       | Web research findings with their evidence legend.                                                  |
| `nextvo_product_matches`        | Research product ↔ listing, with class, confidence and evidence.                                   |
| `nextvo_product_import_reviews` | The owner's review queue. A partial unique index keeps one _pending_ candidate per source product. |
| `nextvo_crawler_runs`           | Every run, including refusals and failures, with counts and timings.                               |

`nextvo_crawler_rate_allow(source, max, window_seconds)` is the database-backed crawler
rate limit: it counts runs from `nextvo_crawler_runs`, so the limit survives a cold start
and is visible beside the activity it throttles.

**Rollback.** `supabase/migrations/down/20261211100000_nextvo_zenitsu_supplier_intelligence.down.sql`
drops exactly these objects in reverse dependency order and touches nothing else. It is
exercised by `tests/sql/db-supplier-intelligence.test.ts`: apply → roll back → assert gone
→ re-apply.

**Nothing in this file writes to `products`.** Import happens only through the review
queue and the existing product editor, on the owner's decision.

---

---

## Stage 16 — `20261215100000_nextvo_zenitsu_mobile.sql`

The backend additions the Android app (separate repository: `AKIRA14-sys/zenitsu-android-`)
calls. Additive and non-destructive: nothing is dropped or deleted, and no existing policy
is weakened.

| Object                                                    | Kind      | Holds                                                                                                                                                                                                                                        |
| --------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nextvo_push_devices`                                     | new table | One FCM token per installation, owned by `admin_id`, with `active`/`revoked_at`/`last_error`. No client write grant: registered and revoked only through the two definer functions below.                                                    |
| `nextvo_call_events`                                      | new table | Append-only call lifecycle log (`created`, `status_changed`, `push_sent`, `push_skipped`, `push_failed`, `summary_saved`), written by a trigger on `nextvo_call_sessions` and by the service role for push outcomes. Read-only to the owner. |
| `nextvo_call_summaries`                                   | new table | One summary + up to ten follow-ups per finished call, keyed uniquely by `session_id`. Read-only to the owner; written only through `nextvo_call_summary_save`.                                                                               |
| `nextvo_call_start_mobile(uuid)`                          | function  | Starts an outgoing call with `transport = 'mobile'`, `direction = 'outgoing'`. Same one-live-call rule as `nextvo_call_start`.                                                                                                               |
| `nextvo_call_summary_save(uuid, text, jsonb, text, text)` | function  | Saves a summary for a finished call the caller owns; refuses a live call; idempotent (a second save returns the first row).                                                                                                                  |
| `nextvo_push_device_register(text, text, text, text)`     | function  | Validates and upserts this admin's FCM token. A repeat registration of the same token updates the same row.                                                                                                                                  |
| `nextvo_push_device_revoke(text)`                         | function  | Marks this admin's token inactive. Another admin's token is untouched and returns `false`.                                                                                                                                                   |
| `nextvo_dispatch_briefing_call(text, text, text)`         | function  | Service-role only. Turns an _already allowed_ morning/evening briefing into a ringing incoming call for each admin with an active device, honouring `event_calls_enabled`, the daily ceiling and one-ring-at-a-time.                         |
| `nextvo_call_history_mobile(text, integer, integer)`      | function  | Paged history with `direction`, `transport`, `ring_reason` and the stored summary; scoped to `auth.uid()`.                                                                                                                                   |
| `nextvo_call_detail(uuid)`                                | function  | One call as jsonb: session, full transcript, summary. `null` when the call is not the caller's.                                                                                                                                              |
| `nextvo_record_call_event()` + trigger                    | trigger   | Records `created` and status transitions into `nextvo_call_events`. Never changes the session row and never raises.                                                                                                                          |

Two checks are widened, each a superset of the previous set:

- `nextvo_call_sessions.transport` accepts `'mobile'` as well as `'browser'`.
- `nextvo_call_turns.origin` accepts `'device'` as well as `'browser'`, `'server'` and `'typed'`.

`nextvo_call_add_turn` is replaced to accept `'device'` from a signed-in admin (the phone's
own speech recogniser — the same unverified trust level as `'browser'`). `'server'` remains
exclusive to the service role.

The requested "call settings" surface is **not** a new table: it reuses
`nextvo_zenitsu_call_preferences` (incoming calls, ring length, daily cap),
`nextvo_notification_rules` (`morning_briefing`/`evening_briefing` enabled + quiet hours)
and the existing `zenitsu` row in `nextvo_store_settings` (voice id, address). The app's
Settings screen edits those through `/api/mobile/settings`.

**What this deliberately does not create:** a second `nextvo_call_sessions` table, a second
preferences store, a parallel briefing scheduler, or any server-side speech-to-text. The
existing `nextvo_call_*` tables are reused as they are.

**Rollback.** `supabase/migrations/down/20261215100000_nextvo_zenitsu_mobile.down.sql`
drops exactly the objects above and restores the two checks and `nextvo_call_add_turn` to
their previous definitions. It is exercised by `tests/sql/db-mobile.test.ts`: apply →
roll back → assert gone → re-apply.

**New environment variables (all optional; absent features fail closed):**

| Variable                                                               | Used by                             | If unset                                                                |
| ---------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------- |
| `FIREBASE_SERVICE_ACCOUNT_JSON`                                        | `src/lib/server/mobile/fcm.ts`      | No ring push is sent; the app still finds a ring by polling while open. |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | same (alternative to the JSON blob) | as above                                                                |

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

## Stage 17 — `20261211140000_nextvo_zenitsu_knowledge.sql`

Adds the knowledge layer for the training/knowledge work: four tables, all additive,
all admin-gated.

### Tables

- `nextvo_zenitsu_knowledge` — Knowledge Base entries (10 categories, statuses
  `draft → pending_approval → approved → archived`), with `created_by`/`updated_by`.
- `nextvo_zenitsu_knowledge_revisions` — one row per edit (title, content, status at
  the time), cascade-deleted with the entry.
- `nextvo_zenitsu_teach_examples` — "Teach Zenitsu" examples: question, preferred
  answer, explanation, category, same status workflow.
- `nextvo_zenitsu_instruction_versions` — draft/published/archived history for the
  system instructions. The live value stays in `nextvo_store_settings` (the zenitsu
  key); this table is the history beside it, written in the same publish flow.

### Retrieval note

No vector or embedding extension exists in this schema (no `create extension` in any
migration), so conversation retrieval is structured SQL search over **approved rows
only** — ILIKE on sanitised tokens, capped, rendered with truncation. No new paid
dependency is introduced.

### RLS

`enable row level security` on all four tables, every policy gated by
`public.nextvo_is_admin()`, `revoke all … from anon`. AI reads happen server-side
through the existing service-role client (never given to a browser).

### Sibling file (not Zenitsu-named, same work)

`20261211130000_nextvo_ai_usage_observability.sql` adds observability columns to
`nextvo_ai_usage` (turn id, requested model, attempt index, fallback flag) for the
usage analytics. The sink degrades to the base columns until it is applied, and the
analytics API reports `fallback_available: false` rather than inventing a zero.

### Verification

- `tests/zenitsu-knowledge.test.ts` — approval state machine, approved-only
  retrieval, instruction empty/oversized guards, rollback audit, route gating.
- `tests/ai-usage-analytics.test.ts` — aggregation, honest degradation, caps.
- `tests/integration.test.ts` — this document lists every file; nothing is
  destructive; no policy widens access.

### Rollback

None shipped, by design: the tables are new and nothing existing is altered. If the
work is withdrawn before applying, simply do not apply this file.

---

## Stage 18 — `20261218000000_nextvo_zenitsu_chat_idempotency.sql`

The retry-duplication fix for chat (master brief §1.9). The admin screen re-sends a
failed message with the same client-generated uuid; without a place to store that uuid,
a retry whose first request had actually reached the server appended the owner's
message a second time and paid for a second answer.

**What it adds**

- `nextvo_zenitsu_messages.client_message_id uuid` — one uuid per logical send,
  supplied by the screen, ignored by callers that do not send one.
- A partial unique index on `(conversation_id, client_message_id) WHERE
client_message_id IS NOT NULL` — the database-level guarantee that the same send,
  twice, cannot become two rows. Unkeyed and pre-existing rows are outside the index
  entirely.

**How the code behaves**

- The screen generates the key per send, keeps it on the optimistic bubble, and a
  retry reuses it only while the send never completed — "Ask that again" on a finished
  exchange is a deliberate new question with a new key.
- The route claims the key _before_ the model runs, so a retry arriving mid-generation
  finds the stored question and waits for the first answer instead of buying a second
  one; a stored answer is replayed (`replayed: true`) in both the JSON and NDJSON
  shapes without any model call.
- If the column does not exist yet (this file not applied), every keyed path degrades
  to today's behaviour and the send still works — idempotency is an enhancement, not a
  dependency.

### Verification

- `tests/sql/db-zenitsu-chat-idempotency.test.ts` — the index exists, the duplicate is
  refused by Postgres itself, unkeyed duplicates still store, other admins cannot
  write into a conversation they do not own.
- `tests/zenitsu-chat-idempotency.test.ts` — the decision matrix (fresh / replay /
  answer, failed replies never replayed), the missing-column and unique-violation
  classifications, and the source contracts for claim-before-model and key-reuse.
- `tests/integration.test.ts` — this document lists the file; the migration is
  additive and non-destructive.

### Rollback

`supabase/migrations/down/20261218000000_nextvo_zenitsu_chat_idempotency.down.sql`
drops the index and the column; stored messages are untouched (only the key goes), and
the screen reverts to retrying exactly as before.

---

## What is deliberately not in these files

- No `drop table`, `drop column` or `delete` of any kind.
- No policy loosened, and no table made readable by `anon`.
- No service-role key, credential or environment value.
- No backfill that rewrites existing financial records. The `message_count` backfill in
  Stage 1 only recomputes a cache from rows that are already there.
