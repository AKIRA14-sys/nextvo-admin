# Zenitsu voice

**Status:** text-to-speech implemented and unit tested. **Model ids and the paid-fallback
behaviour were verified against the provider's API reference on 2026-12-05** — but the
adapter has still never produced audio against the live provider, because the deployed
credential is rejected (401).

---

## 1. What exists

| Piece          | Where                               | State                               |
| -------------- | ----------------------------------- | ----------------------------------- |
| TTS adapter    | `src/lib/server/voice/fish.ts`      | Built, 15 tests                     |
| Speak endpoint | `POST /api/zenitsu/speak`           | Built, admin-only                   |
| Listen button  | `/zenitsu` chat page                | Built                               |
| Briefing audio | `/api/cron/briefing` returns base64 | Built, off unless a voice is chosen |

## 2. The paid-fallback trap

Fish Audio's API reference states that if the `model` header is omitted or set to an
unrecognised value, **the request falls back to `s3-pro`, which is a paid model** ($15 per
million UTF-8 bytes).

"Unrecognised" includes a typo. So a single missing character in an environment variable
is the difference between free and a bill.

The adapter therefore refuses to rely on the default:

- The model id is checked against an allow-list of verified free ids (**`s3-pro-free`**,
  and `s2.1-pro-free` for backwards compatibility).
- Anything else — including the paid ids `s2.1-pro`, `s3-pro`, `s2-pro` and `drama-3` —
  falls back to `s3-pro-free`, and a paid id placed on the config object is refused
  **before any request is made**. There is a test asserting zero fetch calls in that case.
- The header is always sent explicitly, never omitted.
- `latency` is sent as `normal`, never `low`: the provider documents that `low` is not
  available on `s3-pro-free`, so requesting it would be asking for a mode the free tier
  cannot serve.

## 3. No invented voice

`reference_id` is never defaulted. If `FISH_VOICE_ID_ZENITSU` is unset or blank, the
adapter returns `not_configured` and sends nothing. A guessed id would read the owner's
briefings in an arbitrary stranger's voice, which is worse than no audio.

To enable voice:

1. Choose a voice in Fish Audio and copy its model id.
2. Set `FISH_VOICE_ID_ZENITSU` in Vercel. Set `FISH_VOICE_ID_NEZUKO` separately — the two
   agents must not share a voice, for the same reason they do not share a prompt.
3. Set `FISH_API_KEY`.
4. Optionally set `FISH_TTS_MODEL`; leaving it unset is safe and means `s3-pro-free`.

## 4. Why audio is not stored

Briefing audio is returned as base64 in the cron response and played from an object URL
in the browser. There is no audio bucket, and creating one to hold a daily clip would add
a storage system, a lifecycle policy and an access-control surface for no benefit. The
reply is also persisted as text, so nothing is lost when the audio is not kept.

## 5. What voice does not do

- It does not change what is said. The adapter takes text the gateway already produced.
- It is not a second AI engine: no prompt, no model selection, no tool access.
- A TTS failure never loses the text. In the cron, voice is attempted last and its
  failure is reported alongside a successful briefing; in the chat, the written reply
  stays on screen and the notice says so explicitly.

---

## 6. Speech-to-text: recommendation only, nothing built

**Nothing in this repository records or transcribes audio.** This section is a
recommendation, as the brief asked, not a description of existing behaviour.

### The constraint that rules out the obvious answer

Holding a two-way conversation requires a live audio stream up to a provider. Whisper
cannot be used through a free hosted API for this: the popular hosted options are paid
per minute, and self-hosting needs a GPU that a Vercel function does not have. Browser
`SpeechRecognition` supports Chrome on Android but is unavailable or inconsistent in
Safari and in most Android WebViews, which is exactly where an APK would run.

### The recommendation

**Short push-to-talk, transcribed server-side, not a continuous stream.**

1. The owner holds a button; the client records with `MediaRecorder` to `audio/webm`.
2. On release, the clip is POSTed to `/api/zenitsu/transcribe` (a route that does not
   exist yet), capped at ~30 seconds and ~1 MB.
3. The server calls a hosted STT provider and returns text, which is then submitted as a
   normal chat message through the existing endpoint.

Why this shape:

- It needs no WebSocket, no live streaming infrastructure, and no long-lived connection
  that a serverless function cannot hold.
- The transcript enters the same path as typed text, so every rule that already applies
  to Zenitsu's replies applies unchanged. A voice mode cannot become a second, less
  guarded way to ask for a refund.
- A 30-second cap bounds cost per interaction and makes an accidental always-on recording
  impossible.

### Provider choice is still open

There is no free, verified, Nigeria-reachable hosted STT endpoint I can name with
confidence. Committing to one now would be inventing a fact. The decision needs:

- a free tier that permits server-to-server calls, or a self-hosted model on hardware the
  owner controls;
- Nigerian network latency that keeps push-to-talk under about two seconds;
- a data-handling answer, because voice notes can contain customer names and phone
  numbers. The same rule as the LLM providers applies: **never send supplier costs or
  customer records to a free tier that may reuse submissions.**

### What not to build

- Continuous always-on listening. It burns battery, needs a foreground service on
  Android, and turns every accidental phrase into a request.
- Full-screen calls. Android can show a notification-triggered activity, but it cannot
  guarantee a full-screen call UI — the OS decides. No design should promise otherwise.

## 6. Why the default moved from `s2.1-pro-free` to `s3-pro-free`

Recorded 2026-12-05, verified against `docs.fish.audio` rather than assumed.

Three things had changed under this file:

1. **The free tier is now `s3-pro-free`.** It is the same model as the recommended
   `s3-pro`, at $0 under fair-use limits. The API reference documents it explicitly, and
   lists it as the way to try the API at no cost.
2. **The paid fallback changed.** An omitted or unrecognised `model` header now falls back
   to **`s3-pro`**, not to `s2.1-pro`. An earlier version of this document said
   `s2.1-pro`; that is no longer what the provider's reference says. The fallback is still
   a paid model, so the allow-list still exists — what changed is which model the bill
   would land on.
3. **`s2.1-pro-free` was announced free only through 2026-11-30.** It is no longer the
   tier the provider advertises. It is still accepted here so an existing deployment does
   not break, but using it now logs a warning naming the end date and the replacement.

The lesson is the same one the cron failure taught: a value that is correct on the day it
is written can become a bill later, and nothing in a unit test notices, because the test
asserts what the provider used to do. One test in `tests/fish-voice.test.ts` now pins the
default to the free id of the _same_ model the paid fallback would use, so a retirement is
a one-word fix rather than a rewrite.
