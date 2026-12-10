# ZENITSU incoming call system — fix report

**Branch:** `arena/bc2fb711-nextvo-admin` · **PR:** [#24](https://github.com/AKIRA14-sys/nextvo-admin/pull/24)
**Commits:** `791b8cb` (the fix), `8c96c62` (the test that was lying)
**Status:** code complete and verified in CI. **Not deployed. The migration is not applied.**

---

## The one-sentence version

The ring never happened because the capture trigger watched for an `UPDATE` while the product
editor publishes with an `INSERT`, and the ring could not be answered cleanly because two
components both answered it — the overlay posted `answer` and then the call screen answered
again, so one of them always errored.

---

## Root cause, bug by bug

### 1. Publishing a new product produced no incoming call

`nextvo_capture_product_publication` was a `before update of active` trigger. The product
editor creates a published product in a single `INSERT` — `active` is already true, and no
update ever fires. Toggling an existing draft to active _did_ fire, which is why the feature
looked intermittently alive.

**Fix:** the trigger is now `after insert or update of active`, and it compares against `null`
for inserts so a product created as published is captured.

### 2. Service-role publishes produced no event

The capture function required `auth.uid()`. Under the service role there is no end-user JWT, so
`auth.uid()` is null and the insert is discarded. That is the path the admin API uses.

**Fix:** the actor is resolved by `nextvo_publication_actor()` — request JWT first, then the
server-side publish RPC's argument. A browser-supplied admin id is never trusted, because the
browser never supplies one.

### 3. An event could be marked `dispatched` with no call behind it

Dispatch wrote `dispatched` and then inserted the session. A failure in between left the event
permanently "handled" with no call, and no retry could reach it.

**Fix:** a new `dispatching` state is claimed first, the session is inserted, and only then is
the event marked `dispatched`. A crash leaves `dispatching`, which
`nextvo_recover_stale_dispatches()` returns to `pending`.

### 4. A failed dispatch was unretryable — and this one is subtle

The exception handler could not do what the obvious fix would suggest. **A plpgsql `EXCEPTION`
block runs inside the transaction that has already aborted**: it can re-raise, but any write it
attempts is rolled back with everything else. So "mark it failed in the handler" is not
available, and recording `last_error` there is a lie. Worse, on a function _compile_ failure the
handler never runs at all.

**What I did instead:** the handler is hardened so it can only warn, and the state machine is
written so the honest end state is recoverable: a failure after the claim leaves `pending` with
`call_id` null, and healing happens _outside_ the transaction through
`nextvo_recover_stale_dispatches()`. Dispatch and cron both call it before reading the queue.

I confirmed this by direct probe: after a simulated failure the event was `pending`, `attempts`
0, `last_error` **null**. The test asserts that rather than pretending the handler records a
reason it cannot record.

### 5. Answer was answered twice

`IncomingCallHost` POSTed `action: "answer"` and then navigated to the call screen, which called
`adoptIncoming` and set itself live. Exactly one of the two transitions ever succeeded; the other
raised "no longer ringing". That is the double-answer error the brief described.

**Fix:** one writer. The overlay _only_ navigates (`/zenitsu/call?accept=<id>`) and posts only
declines. The call screen adopts the session and owns the transition.

### 6. Rapid taps could beat the guard

The guard was React state, so two taps inside one paint both saw `false`.

**Fix:** `busyRef` — a ref, set synchronously before any await, cleared in `finally` so a
navigation failure does not leave the button dead.

### 7. Publication calls were suppressed at night

The `product_published` rule carried quiet hours, and Lagos midnight falls inside them. That
contradicts the brief directly: a publication is worth knowing about at any hour.

**Fix:** the quiet window for this rule is `0/0` by explicit `UPDATE`. Duplicate protection, the
daily cap and the minimum gap are untouched; approval boundaries are untouched — an
informational call still authorises nothing.

### 8. The ring only appeared if you were already on the call page

The overlay polled every 5 seconds and nothing pushed.

**Fix:** a Realtime channel (`zenitsu-incoming-ring`) subscribing to `postgres_changes` on
`nextvo_call_sessions`, guarded by `SUPABASE_CONFIGURED`, wrapped in `try/catch`, torn down with
`removeChannel`. The poll stays as a floor, because Realtime is not a guarantee.

### 9. (Found during verification) A test asserted the double-answer bug

`tests/overlay-render.test.ts` asserted that clicking Answer POSTs `action: "answer"` — the bug
itself, encoded as design. It passed locally only because a stale bundle in the gitignored
`scripts/preview/out` predated the fix. **A clean clone rebuilt the component, correctly posted
nothing, and failed the build.** This is exactly why CI disagreed with a green local run.

**Fix:** the test now asserts `posted=[]` and that navigation was attempted, against the real
rendered component. The destination stays a source-level assertion because jsdom cannot follow a
cross-document navigation and `location.assign` is an own, non-writable property of a
non-configurable `window.location` — there is no honest way to observe the URL there, and I did
not fake one.

---

## Files changed

| File                                                                    | What changed                                                                                                                                          |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase/migrations/20261209090000_nextvo_publication_capture_fix.sql` | **new**, 560 lines — trigger, capture fn, actor resolver, publish RPC, `dispatching` state, dispatch rewrite, two recovery functions, quiet-hours fix |
| `src/components/IncomingCallHost.tsx`                                   | navigate-only answer, `busyRef`, Realtime subscription                                                                                                |
| `src/app/(admin)/zenitsu/call/page.tsx`                                 | `adoptIncoming`, per-state failure messages, mic only after adoption, tracks stopped                                                                  |
| `src/app/api/zenitsu/call/ring/route.ts`                                | `?adopt=` read branch                                                                                                                                 |
| `src/lib/server/zenitsu/event-calls.ts`                                 | `recoverStaleWork()`                                                                                                                                  |
| `src/app/api/zenitsu/call/dispatch/route.ts`                            | heal before dispatch                                                                                                                                  |
| `src/app/api/cron/event-calls/route.ts`                                 | heal before dispatch, report counts                                                                                                                   |
| `tests/sql/db-zenitsu-regressions.test.ts`                              | **new**, 527 lines, 19 cases                                                                                                                          |
| `tests/zenitsu-event-calls.test.ts`                                     | 7 new cases, comment-stripping helper                                                                                                                 |
| `tests/overlay-render.test.ts`                                          | the stale assertion replaced                                                                                                                          |
| `tests/sql/harness.ts`                                                  | grants moved after the migration loop                                                                                                                 |
| `scripts/preview/{harness,click-answer}.mjs`                            | observe the hand-off honestly                                                                                                                         |
| `docs/ZENITSU_MIGRATIONS.md`                                            | file 8 listed; dependency on file 7 stated                                                                                                            |

---

## Migrations: written, **not applied**

**`20261209090000_nextvo_publication_capture_fix.sql`** — 560 lines, additive and idempotent.

Objects it creates or replaces:

- `nextvo_publication_actor()` — new
- `nextvo_capture_product_publication()` — replaced
- `nextvo_capture_product_publication_trg` — **dropped and recreated** (this is the actual fix)
- `nextvo_publish_product(uuid, uuid)` — replaced
- `nextvo_zenitsu_events_dispatching_idx` — new index
- `nextvo_dispatch_event_call(uuid)` — replaced
- `nextvo_recover_stale_dispatches(integer)` — new
- `nextvo_sweep_abandoned_calls(integer)` — new
- one `UPDATE` on `nextvo_zenitsu_notification_rules` setting quiet hours to `0/0`

No table is dropped, no column is removed, no row is rewritten except that one rule. There is
**no backfill**: installing this does not invent events for products that already exist, which
the brief forbade.

**Apply order:** file 7 (`20261208090000_nextvo_zenitsu_product_event_calls.sql`) then file 8.
Without file 8 the most common case — a new product published directly — still does not ring.
Both are listed in `docs/ZENITSU_MIGRATIONS.md`. The migration header carries its own
verification queries and rollback.

**I have not applied this to any database.** It has run only in PGlite, an embedded Postgres, in
the test suite. Real Postgres, RLS under a real service role, and a real Realtime subscription
are all untested.

---

## Actual test and build results

```
npm run verify
  check:sw        pass
  lint            0 errors, 1 warning (tests/ai-gateway.test.ts, pre-existing)
  typecheck       pass
  format:check    pass
  test            726 / 726 pass, 0 fail, 0 cancelled
  build           compiled successfully
```

CI run [48453393773](https://github.com/AKIRA14-sys/nextvo-admin/actions/runs/48453393773):
**Node 22.19.0 pass, Node 24.x pass, Vercel pass, Vercel Preview Comments pass.**

The 726 figure is from a **pristine clone** of the pushed branch with a fresh `npm ci`, not from
my working copy — the earlier local green was a stale-bundle artifact, and I no longer trust a
working-copy number.

### The 19-case SQL suite

One case per defect, plus an end-to-end acceptance case: publish → one event → one ring → answer
once → `connecting`, opening line names the product, second dispatch returns `ignored` with still
one call, second answer refused, adoption still works.

### The tests were checked for teeth

A passing test proves nothing until you have seen it fail. I reintroduced each bug and watched:

- Restoring the `update`-only trigger → 5 cases red → restored → green.
- Restoring the overlay's `answer` POST → overlay case red → restored → green.

---

## Was a real publish → ring observed?

**No.** This sandbox has no Supabase credentials and no browser, so:

- No product was published against the real project.
- No phone rang.
- No Realtime event arrived over a websocket.
- Zenitsu did not speak.

What _was_ observed: the database logic end to end in PGlite, the real React overlay rendered in
jsdom with its Answer button clicked, and the full Next.js build compiling. Those are real and
they are not the same as the acceptance condition. **The acceptance condition depends on you
applying the migration to a real project.**

---

## Remaining limitations, stated plainly

1. **The migration is not applied.** Nothing rings until it is.
2. **No live verification.** PGlite is not Postgres, and a test double is not a ring.
3. **A closed browser still cannot ring.** The overlay runs in an open tab. This is a web app
   limit, not a bug I can fix here; a true background ring needs a service worker with push, or
   the Android client.
4. **Voice output is dead until `FISH_API_KEY` is reissued** — the 401 is a key problem, not code.
5. **`CRON_SECRET` is unset**, so the cron route fails closed. Dispatch still heals and runs from
   the dispatch route, but the periodic sweep is inactive until that is set.
6. **The settings toggle for event calls is still unbuilt** (carried over from Stage 10).
7. **`s3-pro-free` is free only through 2026-12-31** and must be re-checked before then.
8. **The migration was reviewed by me, not by Postgres.** RLS behaviour under a real service role
   is the highest-risk untested surface.

---

## What you need to do

1. Review `supabase/migrations/20261209090000_nextvo_publication_capture_fix.sql`, especially the
   trigger and the dispatch rewrite.
2. Apply file 7 then file 8 to the real project.
3. Publish a new product from the admin dashboard with a dashboard tab open.
4. Confirm exactly one ring appears, answer it once, confirm the call screen opens and Zenitsu
   speaks.

If any of those four steps misbehaves, that is the report I need — the code is as verified as it
can be without them.
