# ZENITSU — event-triggered calls: completion report

**Feature:** when an administrator publishes a product, Zenitsu rings them inside the admin
website and tells them so.
**Branch:** `arena/bc2fb711-nextvo-admin`, commit `971d2e8`.
**Verify:** `npm run verify` → **683/683 passing**, clean build, clean prettier/tsc/eslint.
**Production database:** unchanged. One migration awaits review.

---

## 1. The original problem

Zenitsu could only be called. Every voice interaction began with the owner opening the call
screen and pressing Call — which means Zenitsu could never tell the owner anything they had
not already thought to ask about. A product going live was silent unless someone happened
to look at the catalogue.

## 2. What the investigation found

Read before writing:

| Area                  | Finding                                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product publication   | **Three** RPCs — `nextvo_admin_set_product_status`, `nextvo_admin_bulk_publication`, and the editor's save. All browser-initiated. No server route owns publication. |
| Truth of "published"  | `products.active = true`. Every path ends in that update and nothing else does.                                                                                      |
| Existing call storage | `nextvo_call_sessions` / `nextvo_call_turns` — good, but states assume an answered call (`connecting` onward). No `ringing`, `declined` or `missed`.                 |
| Notifications         | `nextvo_notification_rules` + `nextvo_notification_gate` — quiet hours, dedup, daily cap and min-gap already built in Stage 4.                                       |
| Realtime              | `postgres_changes` already used by the dashboard.                                                                                                                    |
| Voice / engine        | Fish `speak`, `runZenitsuTurn`, `converse`. Complete.                                                                                                                |

**Root cause of the gap:** there was no event layer at all. Nothing recorded that a
publication had happened, so nothing could react to it.

## 3. The design decision that mattered

The event is captured by a **BEFORE UPDATE trigger on `products`**, not by a call from the
application. Two reasons, both about correctness rather than taste:

- **Every path is covered.** Three publication functions means three call sites and a
  fourth in the editor — four places to forget, and the first forgotten one never rings.
- **It is inside the publisher's transaction.** The spec says a rolled-back publication
  must not notify anyone. A trigger gives that for free; an application-level
  publish-then-record pair has a window in between where a crash loses the notification,
  and the reverse ordering has a window where an event is sent for a publish that never
  committed.

The handler reads from that outbox. It is a **poller** rather than a database webhook:
webhooks fire outside the transaction and need a public endpoint plus a shared secret, both
of which reintroduce the inconsistency the outbox exists to remove.

## 4. Code reused, not rebuilt

| Reused                                       | Instead of                                    |
| -------------------------------------------- | --------------------------------------------- |
| `nextvo_notification_gate`                   | A second quiet-hours/cap/dedup implementation |
| `nextvo_call_sessions` / `nextvo_call_turns` | A parallel "incoming call" table              |
| `converse` / `runZenitsuTurn`                | A second conversation engine                  |
| Fish `speak`                                 | A second voice path                           |
| The existing `/zenitsu/call` screen          | A second call screen                          |
| Supabase Realtime + existing poll patterns   | A new websocket per admin                     |

The call screen was extended, not duplicated: `ensureMicrophone` and `startRecognition`
were extracted from `startCall` so an incoming call adopts the same engine via `?accept=`.

## 5. Every file changed

**New**

- `supabase/migrations/20261208090000_nextvo_zenitsu_product_event_calls.sql`
- `src/lib/server/zenitsu/event-calls.ts`
- `src/components/IncomingCallHost.tsx`
- `src/app/api/zenitsu/call/ring/route.ts`
- `src/app/api/zenitsu/call/dispatch/route.ts`
- `src/app/api/cron/event-calls/route.ts`
- `tests/sql/db-step10.test.ts` (30 tests)
- `tests/zenitsu-event-calls.test.ts` (22 tests)
- `docs/ZENITSU_EVENT_CALLS.md` (this report)

**Modified**

- `src/app/(admin)/layout.tsx` — mounts the overlay inside the auth boundary
- `src/app/(admin)/zenitsu/call/page.tsx` — accepts an incoming call, extracted two helpers
- `src/app/globals.css` — ring animation, with a reduced-motion fallback
- `vercel.json` — the cron reconciler, once daily (Hobby plan limit; see below)
- `docs/ZENITSU_MIGRATIONS.md` — Stage 10 section

## 6. Database migration

One file: `20261208090000_nextvo_zenitsu_product_event_calls.sql`. **Not applied to
production.** Full detail and verification queries are in `docs/ZENITSU_MIGRATIONS.md`
under Stage 10.

Adds: one trigger and its function; `nextvo_zenitsu_events`; `nextvo_zenitsu_call_preferences`;
four definer functions (`dispatch`, `answer`, `decline`, `mark_missed`); one view; five
nullable columns on `nextvo_call_sessions`; one widened check constraint; one seeded rule.

**No `drop table`, no `drop column`, no `delete`.** The only `drop` is
`drop constraint if exists` immediately followed by the widened `add constraint` — the
standard way to widen a check — and every previously valid status remains valid.

## 7. Does the trigger work? Yes — with evidence

Executed against real Postgres (PGlite), then captured as a permanent test:

```
1. draft created, active: false
2. after publish, active (storefront visible): true
3. events created: 1
4. dispatch outcome: { outcome: "ringing", call_id: "1fdbee5e-…" }
5. ringing call: { status: "ringing", direction: "incoming",
                  reason: "New product published: NEXTVO Kettle" }
   opening line: "Sir, a new product has just been published on the NEXTVO
                  storefront: NEXTVO Kettle. I wanted to keep you informed."
6. after Answer, status: "connecting"
7. transcript: seq 1 — zenitsu/server
8. full transcript origins: [server, browser, server]
9. after End: { status: "ended", ended_reason: "owner" }
10. same event dispatched again: { outcome: "ignored" } — calls for that event: 1
```

Negative cases, all tested:

| Case                         | Result                                            |
| ---------------------------- | ------------------------------------------------- |
| Draft saved                  | No event                                          |
| Published product edited     | No new event                                      |
| Unpublished                  | No event                                          |
| Republished after unpublish  | A new event (correctly — it is a new publication) |
| Publication rolled back      | **No event, no published row**                    |
| Same event dispatched twice  | `ignored`; exactly one call                       |
| Second event while one rings | `deferred`, returned to `pending`, not dropped    |

## 8. Does the incoming-call interface work? Yes — with a stated limit

Rendered in the authenticated layout, so it reaches the owner on any admin page. Verified
present in both client and server bundles. Full-screen, ZENITSU name, pulsing avatar,
reason, the sentence Zenitsu will say, green Answer and red Decline with labels, and the
disclosure line. Runs were made against the live server:

- `/api/zenitsu/call/ring` → `503 {"error":"Supabase is not configured."}` unauthenticated
- `/api/cron/event-calls` → `503 "refusing to run unauthenticated"` — **fails closed**
- `POST /api/zenitsu/call/dispatch` unauthenticated → `503`, never reaching the
  service-role client

### The component was rendered, not just compiled

The sandbox has no browser — Playwright's CDN and the Debian package mirrors are both
blocked, and the bundled Chromium from npm could not find libnss3. So the overlay was
rendered the harder way: **esbuild bundles the real `IncomingCallHost`, jsdom mounts it, and
the tests assert on the resulting DOM.**

```
DOM length: 4032
PASS  dialog with aria-label          PASS  green Answer button
PASS  role=dialog, aria-modal        PASS  red Decline button
PASS  ZENITSU name                   PASS  labels beneath buttons
PASS  INCOMING VOICE CALL            PASS  avatar present
PASS  reason names the product       PASS  disclosure line
PASS  opening sentence shown
ALL CHECKS PASSED
```

The buttons were then **clicked**, and what reached the network observed:

```
decline: posted=["decline"] dismissed=true
answer:  posted=["answer"] navigated=/zenitsu/call?accept=…
```

The bundle was also searched for `getUserMedia` and it is absent — the overlay does not touch
the microphone, which is the promise the disclosure line makes.

A rendered copy is checked in at `docs/preview/incoming-call-overlay.html`, and a picture of
the same screen at `docs/preview/incoming-call-overlay.png`. Both are generated from the real
render by `scripts/preview/`.

**What that still does not prove:** that Supabase Realtime delivers the ring to a live
browser, that the tone plays past the autoplay policy, or that a real microphone transcribes.
Those need a configured project and a human. The difference from before is that the markup,
the interaction and the hand-off are now demonstrated rather than assumed.

## 9. Does the voice conversation work?

The path is the **existing** one, unchanged: browser speech recognition → `/call/turn` →
`converse` → Fish audio. Answering replays the opening line through the same `speakReply`
used by every other Zenitsu reply.

**No speech-to-text provider is configured** and none is pretended. Transcription is the
browser's `SpeechRecognition`: Chrome and Edge have it, Firefox generally does not, and
those owners type. That limitation predates this work and is unchanged by it.

## 10. Test results

```
npm run verify
  tests 694 · pass 694 · fail 0
  build: clean        prettier: clean        tsc: clean
  eslint: 0 errors (1 pre-existing warning, tests/ai-gateway.test.ts)
```

These are the numbers after the deploy failures described in section 13 were fixed, and they
are reproduced from a **clean clone** of the commit — not from a working tree that happened
to have build output in it, which is how the second failure stayed hidden.

63 new tests. Of those, 30 execute real SQL through real RLS policies, including one
continuous end-to-end walk with no resets between steps.

**Tests that failed first and what they taught:**

- Six failures were one cause: the notification gate's rate limit and the new per-owner
  ceiling correctly refusing calls in a suite that fires a dozen in a second. Fixed by
  giving tests headroom _and_ adding two tests that assert the limits do apply.
- The rollback test poisoned the shared connection by aborting a transaction. Rewritten
  with a savepoint, which proves the same property at no cost to later tests.
- A `microphone` assertion failed on the file's own **comment** explaining that
  `getUserMedia` is absent. The test now strips comments — it was checking prose, not code.
- A decline assertion failed because the action is passed as a parameter. The test now
  checks the call site and the request body, which is what actually ships.

## 11. Remaining limitations

1. **A closed browser cannot be called.** No service-worker push. If the dashboard is shut,
   the event stays pending; a daily cron then marks it stale rather than ringing it. Nothing
   is silently lost, but nobody's phone rings. This is an honest limitation of a
   browser-based call.
2. **There is no fast cron, and there cannot be one on this plan.** Vercel Hobby allows a
   cron to run once per day. A five-minutely schedule is rejected during deployment — it does
   not degrade, it fails the whole deploy, which is exactly what happened (section 13). The
   route is now a once-daily _reconciler_: it drains the queue and closes out rings that
   expired unattended. It is not, and must not be described as, a delivery path.
3. **No audio recording.** By design. The transcript is the record.
4. **Untested against real Supabase.** PGlite is Postgres, not Supabase; Realtime delivery
   specifically is not exercised here.
5. **`CRON_SECRET` is not set in Vercel.** The reconciler fails closed (503) until it is
   set, which is deliberate. The in-dashboard path works without it.
6. **Ringtone autoplay is subject to browser policy.** It is attempted, its failure is
   swallowed, and the visual ring carries the call regardless.

## 12. What to do

1. Review and apply `20261208090000_nextvo_zenitsu_product_event_calls.sql`.
2. Set `CRON_SECRET` in Vercel if the daily reconciler should run (it only sweeps; it will
   not ring anyone).
3. Publish a product on the deployed admin, with the dashboard open, and confirm the ring —
   this is the one step that needs a human and a real browser.
4. Answer it, say "yes, that was me", and check the transcript records your words as
   `browser` and Zenitsu's as `server`.

## 13. The deploy that failed, and what it cost

Worth recording, because two of these three defects were invisible to a green local run.

The Vercel check on this feature's pull request failed. So did every deploy after it, and
`main` went on serving the previous commit — the merge reported "merged", but Stage 10 was
never live. **Production was not broken; production was stale**, which is the failure mode
that is easy to miss for days.

The deployment record said why, and the build log would not have:

```
Hobby accounts are limited to daily cron jobs. This cron expression
(*/5 * * * *) would run more than once per day.
```

`vercel.json` is validated during deployment, before the build starts. Nothing in CI
typechecks it, lints it or runs it, so the repository was green while the deploy was
impossible.

Three separate defects were behind one red check:

1. **The cron was impossible on this plan.** Fixed by scheduling it daily and rewriting
   every description of it — the route comment, this document, and the migration doc — to
   say it reconciles rather than delivers. `tests/vercel-config.test.ts` now parses
   `vercel.json` and fails on any schedule more frequent than once a day. Proven by
   reintroducing the old expression: it fails with `runs 288x/day`.
2. **`npm run verify` never ran `prettier --check`.** It formatted `src` and `tests` with
   `--write` and then claimed success, so four files — including committed source — were
   unformatted while the local pipeline passed. `verify` now runs `format:check` first, so it
   is a superset of what CI does rather than a different set of steps.
3. **The overlay tests depended on a build output that nothing built.** `out/` is gitignored,
   so a clean checkout had no `overlay.bundle.js` and all six tests died with ENOENT. They
   passed locally only because a hand-run had left the file there. The scripts now build it
   themselves when missing (`ensure-bundle.mjs`).

The general lesson, which is why these are written down: each defect was a step that passed
in the one environment where a precondition happened to already be true. The fix in each
case was to make the precondition explicit or to reproduce the environment that lacked it —
`npm ci` from a clean clone, not a warm working tree.

**Verified after the fix:** all four checks green on the branch — `Verify (Node 22.19.0)`,
`Verify (Node 24.x)`, `Vercel`, `Vercel Preview Comments`. The deployment is `READY`, and
Vercel's own record of it lists the accepted schedules, `0 5 * * *` among them. 694/694 tests
pass in a clean clone.
