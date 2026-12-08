# ZENITSU — calling

What the call feature actually does, and — more importantly — what it does not.

## The short version

There is **no server-side speech-to-text** in this project. No STT provider is configured,
and none is being pretended. A "call" is:

1. Your browser turns your speech into text, locally, using `SpeechRecognition` /
   `webkitSpeechRecognition`.
2. The **text** is sent to `/api/zenitsu/call/turn`, which runs the same assistant as chat.
3. The reply is sent to Fish Audio for a voice, if a Fish key is configured.

Audio never goes to this server. There is no media server, **no WebRTC, and no relay** —
the call is a text conversation with a browser-provided voice interface on top. If your
browser has no speech recognition, the call still works and you type your side of it.

This is stated first because a call screen that _looks_ like it is working while silently
transcribing nothing would be worse than this paragraph.

---

## What each part does

### Listening

|                        |                                                                         |
| ---------------------- | ----------------------------------------------------------------------- |
| **Where**              | The browser. `webkitSpeechRecognition` where available.                 |
| **Language**           | `en-NG`, so Nigerian English is recognised as itself.                   |
| **Server involvement** | None. The audio is never sent to Next.js, Supabase or any provider.     |
| **Fallback**           | Typing. Present on the screen at all times, not hidden behind an error. |

The support matrix follows the browser, not us: Chrome and Edge have it, Firefox generally
does not, Safari's implementation differs. The screen detects this on mount and says which
one you have before you start, because finding out by talking into a dead microphone is the
worst outcome.

### Speaking

|                     |                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Provider**        | Fish Audio, `s2.1-pro-free` by default.                                                                                                                                    |
| **Configured by**   | `FISH_VOICE_ID_ZENITSU` + a Fish API key.                                                                                                                                  |
| **If unconfigured** | The reply is still written to the transcript; the response says `voice: { generated: false, reason }` and the screen says audio is off. The call continues as a text call. |

Free model ids only. An omitted or unrecognised `model` falls back to a **paid** model at
Fish, so the adapter always sends one explicitly. See `docs/ZENITSU_VOICE.md`.

### The transcript

Every turn is stored in `nextvo_call_turns` with an **`origin`**:

| Origin    | Means                                                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `browser` | The browser's speech recognition produced this text. Not independently verified — the browser could be wrong about what you said. |
| `typed`   | You typed it during the call.                                                                                                     |
| `server`  | Zenitsu generated it.                                                                                                             |

`origin = 'server'` is written only by the server, using the service-role client. The
database refuses `server` from any other caller — a signed-in browser can write `browser`
or `typed` and nothing else. Without that rule, a transcript could not answer the only
question that matters about it: which words did a human actually say.

---

## Permissions

The screen distinguishes six situations, because they need six different responses:

| Situation       | What you are told                                                        | Retry helps?                              |
| --------------- | ------------------------------------------------------------------------ | ----------------------------------------- |
| **denied**      | Allow it in your browser's site settings, then reload.                   | No — the browser will not prompt twice.   |
| **no-device**   | No microphone was found. Connect one and reload.                         | No — permissions cannot conjure hardware. |
| **busy**        | The microphone is in use by another application. Close it and try again. | Yes.                                      |
| **insecure**    | Microphone access needs an https page. You can type instead.             | No.                                       |
| **unsupported** | This browser cannot capture audio. Type instead.                         | No.                                       |
| **unknown**     | Could not start the microphone. Try again, or type instead.              | Yes.                                      |

The permission state is also read **before** the call with the Permissions API, so a
microphone you blocked months ago is visible on the screen rather than discovered by
tapping a button that does nothing.

Speech recognition is treated as its own permission: Chrome can grant microphone capture
and still block recognition, and saying "microphone denied" in that case would be false.

The capture stream is released immediately after permission is granted. Nothing is
recorded, so holding the device would light the browser's recording indicator for the whole
call while no audio was being kept.

---

## Limits

| Limit                  | Value                             | Enforced where                                                                    |
| ---------------------- | --------------------------------- | --------------------------------------------------------------------------------- |
| Maximum call length    | 15 minutes                        | The turn route, checked per turn. The server ends the call with reason `timeout`. |
| Maximum turn length    | 1,000 characters                  | Server-side validation, before the database's own 8,000-char check.               |
| Live calls per admin   | 1                                 | A partial unique index, so two tabs cannot both bill turns.                       |
| Abandoned call cleanup | swept after 20 minutes by default | `nextvo_call_sweep_abandoned`, called when the history page loads.                |

A crashed browser leaves a session open; the sweep exists because otherwise that session
would block the admin from ever calling again.

---

## What Zenitsu can do on a call

The same assistant, with a **read-only** tool allowlist:

`revenue_summary`, `order_status_breakdown`, `customer_registrations`,
`low_stock_products`, `top_products`, `orders_needing_attention`.

`request_approval` is deliberately **not** available on a call. A spoken request is easy
to produce by accident — misrecognition, a television, a passing conversation — and an
approval prompt triggered by background noise is exactly the failure the approval system
exists to prevent. Anything that needs approval is done in the chat, where the request is
typed or at least visible before it is submitted.

Zenitsu cannot spend money on a call. It can report what the database says.

---

## History and privacy

`/zenitsu/call/history` lists past calls with search over the transcript, per-call JSON
export, and an editable note.

- **Isolation is the database's.** `nextvo_call_history` filters on `auth.uid()` inside
  Postgres. A bug in the page would show too few calls, never too many.
- **A guessed id tells you nothing.** Another admin's call id and a nonexistent one
  produce the same response.
- **Calls cannot be edited.** The transcript is append-only; the only client-writable
  column is your own note.
- **Exports carry their provenance.** The JSON explains what `browser`, `typed` and
  `server` mean, because a file outlives the screen that explained it.
- Times are shown in `Africa/Lagos`.

---

## Environment

| Variable                | Required | Effect if absent                                       |
| ----------------------- | -------- | ------------------------------------------------------ |
| `FISH_API_KEY`          | No       | Replies are text-only; the call still works.           |
| `FISH_VOICE_ID_ZENITSU` | No       | Voice is off; `voice.generated = false` with a reason. |
| `FISH_MODEL`            | No       | Defaults to `s2.1-pro-free`.                           |

No STT variable exists, because there is no STT provider.

---

## Known limitations, stated plainly

1. **Transcription is only as good as the browser.** It is not verified, and no confidence
   score is stored. A misheard word is recorded exactly as the browser heard it.
2. **No speaker diarisation.** A speaker in the room other than the owner is not
   distinguished; their words enter as `browser` origin.
3. **No recording.** There is no audio to go back and listen to, by design: storing audio
   of a private conversation is a decision this feature does not make on the owner's behalf.
4. **No mid-call handover to a human.**
5. **Firefox cannot listen.** It types, or it does not call.
6. **The Android app does not call.** The backend contract documented in
   `docs/ZENITSU_ANDROID_BACKEND.md` covers `/chat` and `/speak`; calling is web-only until
   it is built in that separate repository, and it is not built there.
