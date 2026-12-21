"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  History,
  Loader2,
  Mic,
  MicOff,
  PhoneCall,
  PhoneOff,
  Volume2,
  VolumeX,
} from "lucide-react";
import { createCallPlayer, audioBlob, type CallPlayer, type PlaybackState } from "@/lib/call-audio";
import {
  createRecognitionController,
  detectSpeechRecognition,
  type RecognitionController,
} from "@/lib/call-recognition";
import { CALL_DISCLOSURES, CALL_TRANSPORT_NOTE, MAX_CALL_SECONDS } from "@/lib/server/zenitsu/call";
import {
  micAdvice,
  readPermissionState,
  requestMicrophone,
  type MicFailure,
  type MicPermission,
} from "@/lib/microphone";
import { ARE_YOU_THERE, SILENCE_END_MESSAGE, announcementForTools, silenceAction } from "@/lib/call-announcements";

/**
 * The call screen.
 *
 * This is a voice conversation, done honestly with what the project actually has:
 *
 * - **Listening** uses the browser's SpeechRecognition, and starts automatically when the
 *   call goes live. It restarts itself whenever the browser ends a session, and it is
 *   paused for exactly as long as Zenitsu is speaking — otherwise the microphone hears the
 *   speaker and the call answers its own voice. If the browser has no recogniser — Firefox
 *   today, among others — the screen says so and offers typing instead of pretending the
 *   microphone failed.
 * - **Speaking** plays the audio the turn route already generated with the server's Fish
 *   adapter — the same provider and voice configuration the chat Listen button uses. It no
 *   longer asks for a second copy. Output is ON by default and unlocked inside the Start
 *   call gesture; if a browser still blocks playback the owner gets an Enable audio button
 *   and the reply is kept until they use it.
 * - **The audio never leaves the page.** There is no media server in this project; what
 *   travels to the server is the transcript text, which is exactly what the route labels
 *   as browser-origin.
 *
 * The thing this screen must never do is look alive when it is not. Every failure below
 * has a visible state: no microphone, no recognition, no voice, session ended, provider
 * down.
 */

type CallTurn = {
  role: "owner" | "zenitsu";
  text: string;
  at: number;
  /**
   * True only for a bubble painted from streamed `delta` events — provisional text the
   * next `tool` event may drop and the terminal `done` always replaces. One at a time,
   * identified by the flag rather than an index so an announcement appended mid-stream
   * cannot be mistaken for it.
   */
  streaming?: boolean;
};

/**
 * The turn route's payload. In JSON mode it is the response body; in stream mode it is
 * the terminal `done`/`error` event — byte-for-byte the same fields, because the server
 * builds both from one answer phase, so the two shapes cannot drift apart.
 */
type TurnPayload = {
  type?: string;
  tools?: string[];
  /** A `delta` event carries a fragment of provisional reply text. */
  text?: string;
  reply?: string;
  error?: string;
  provider?: string | null;
  model?: string | null;
  fallbackUsed?: boolean;
  requested?: { used?: boolean; reason?: string } | null;
  voice?: {
    generated: boolean;
    reason?: string;
    audioBase64?: string;
    contentType?: string;
    /** Streamed turns speak phrase chunks; the full reply must not be spoken twice. */
    streamed?: boolean;
    chunks?: number;
  };
  /** Stream-only event fields. */
  state?: string;
  sequence?: number;
  audioBase64?: string;
  contentType?: string;
  reason?: string;
  chunks?: number;
  unavailable?: string[];
  ended?: boolean;
  endMessage?: string;
};

type CallState = "idle" | "starting" | "live" | "ending" | "ended";

export default function CallPage() {
  const [state, setState] = useState<CallState>("idle");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<CallTurn[]>([]);
  const [interim, setInterim] = useState("");
  const [listening, setListening] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Why the call is over when Zenitsu hung up — shown with the ended state. */
  const [hangup, setHangup] = useState<string | null>(null);
  // The model that actually answered the last turn of this call.
  const [modelIndicator, setModelIndicator] = useState<string | null>(null);
  /** The owner's setting: written replies during calls. Defaults to visible. */
  const [showWritten, setShowWritten] = useState(true);
  const [voiceState, setVoiceState] = useState<"unknown" | "on" | "off">("unknown");
  // The server already says why no audio was made; showing a guess instead of its reason
  // is how "no voice configured" gets reported for a provider that simply rejected the key.
  const [voiceReason, setVoiceReason] = useState<string | null>(null);
  const [speechSupport, setSpeechSupport] = useState<"unknown" | "yes" | "no">("unknown");
  const [micPermission, setMicPermission] = useState<MicPermission>("unknown");
  const [micFailure, setMicFailure] = useState<MicFailure | null>(null);
  const [micLabel, setMicLabel] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [elapsed, setElapsed] = useState(0);
  // Speaker state is visible because it is not the same question as "is it playing".
  const [playback, setPlayback] = useState<PlaybackState>({ playing: false, speakerOn: true, blocked: false });
  const [micMuted, setMicMuted] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playerRef = useRef<CallPlayer | null>(null);
  const controllerRef = useRef<RecognitionController | null>(null);
  /**
   * True while Zenitsu is speaking. The recognition controller is paused for exactly this
   * window, which is the whole defence against the call hearing its own voice.
   */
  const speakingRef = useRef(false);
  /** A reply that arrived while audio was blocked, replayed when the owner enables it. */
  const pendingReplyRef = useRef<{ base64: string; contentType?: string } | null>(null);
  const searchParams = useSearchParams();
  const acceptId = searchParams.get("accept");

  const startedAtRef = useRef<number>(0);
  const sessionRef = useRef<string | null>(null);
  const endedRef = useRef(false);
  /**
   * Silence bookkeeping for the "are you there" nudge: when Zenitsu last heard or
   * said anything, and whether the nudge has already been said for this stretch.
   * Refs, not state — a re-render must not restart the countdown.
   */
  const lastActivityRef = useRef<number>(Date.now());
  const silenceNudgedRef = useRef(false);

  // Feature detection, so the UI can be honest before the owner taps anything. The
  // permission state is read too: a browser that has already blocked the microphone will
  // not prompt again, and finding that out by tapping a button that silently fails is
  // worse than reading it here.
  useEffect(() => {
    const candidate = window as unknown as Record<string, unknown>;
    const has =
      typeof candidate.SpeechRecognition === "function" || typeof candidate.webkitSpeechRecognition === "function";
    setSpeechSupport(has ? "yes" : "no");

    void readPermissionState({
      queryPermission: navigator.permissions?.query
        ? async () => {
            const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
            return status.state;
          }
        : undefined,
    }).then(setMicPermission);
  }, []);

  /**
   * The player is created once and bound to this page's audio element, so the element the
   * owner's gesture unlocked is the same element every reply plays through.
   */
  useEffect(() => {
    if (!audioRef.current || playerRef.current) return;
    playerRef.current = createCallPlayer({
      audio: audioRef.current,
      onState: setPlayback,
    });
    // The element is intentionally not torn down here: the player holds an object URL
    // until playback ends, and stop() is what releases it.
    return () => {
      playerRef.current?.stop();
    };
  }, []);

  // The owner's "show written responses during calls" setting governs this surface too.
  // The chat console already honours it; a setting that only half applies is one the
  // owner cannot trust. A failed read leaves the transcript visible — hiding the only
  // text on screen because a settings request failed would be the worse default.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/zenitsu/settings");
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as {
          settings?: { showWrittenResponsesDuringCalls?: boolean };
        };
        const value = payload.settings?.showWrittenResponsesDuringCalls;
        if (!cancelled && typeof value === "boolean") setShowWritten(value);
      } catch {
        /* keep the default */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // A call left open would keep billing turns; the clock is visible for that reason.
  useEffect(() => {
    if (state !== "live") return;
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [state]);

  const endCall = useCallback(async (reason: "owner" | "timeout" | "error" | "network" = "owner") => {
    // Dedupe: a double tap, a tool-confirmed end racing the button, and a retry after
    // failure all funnel through here — one attempt at a time.
    if (endedRef.current) return;
    endedRef.current = true;

    // Silence and stop listening before the network call, so the owner never hears
    // Zenitsu finish a sentence after hanging up, and no recognition restart can fire
    // after the hangup was even requested.
    playerRef.current?.stop();
    controllerRef.current?.stop();
    pendingReplyRef.current = null;
    speakingRef.current = false;
    const id = sessionRef.current;
    if (!id) {
      setState("ended");
      return;
    }
    setState("ending");

    // The server must confirm. A non-2xx response or a dead network is a FAILED end —
    // showing "Call ended" over it would be a fake success, and the session row would
    // still read active behind the UI. One idempotent retry (nextvo_call_end coalesces
    // repeats), then honest recovery: local silence kept, mic off, End call available.
    let lastFailure = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await fetch("/api/zenitsu/call", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id, reason }),
        });
        if (response.ok) {
          setError(null);
          setState("ended");
          return;
        }
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        lastFailure = body.error
          ? `The server refused to end the call: ${body.error}`
          : `The server refused to end the call (HTTP ${response.status}).`;
      } catch {
        lastFailure = "The network failed while ending the call.";
      }
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Both attempts failed. The interface must not display a successful server-side
    // hangup: the session may still be open, so we return to the live controls (mic
    // already stopped) with the failure on screen, End call ready to press again, and
    // the server-side timeout sweep as the backstop.
    endedRef.current = false;
    setState("live");
    setError(
      `${lastFailure} The microphone is off — press End call to retry. The session is also swept by the call timeout.`,
    );
  }, []);

  // The cap is enforced server-side as well; this is the polite half.
  useEffect(() => {
    if (state !== "live") return;
    if (elapsed >= MAX_CALL_SECONDS) void endCall("timeout");
  }, [elapsed, state, endCall]);

  /**
   * Plays one reply and gates the microphone around it.
   *
   * Two things changed here, and both were bugs.
   *
   * 1. **It plays the audio the turn already produced.** The turn route generates Fish
   *    audio and returns it as `voice.audioBase64`; the page used to ignore that and POST
   *    the same text to /api/zenitsu/speak, generating the reply twice and paying for it
   *    twice. When a caller has no audio — the opening line, which the database wrote as
   *    transcript text rather than speech — it falls back to the speak route, which is the
   *    same provider and the same voice configuration.
   *
   * 2. **The microphone is paused for the duration.** Without this the recogniser hears
   *    the speaker and sends Zenitsu's own words back as the owner's speech.
   *
   * A failure never loses the reply: the text is already on screen, and the reason is
   * shown. A blocked autoplay keeps the audio so the owner can enable it and hear it.
   */
  const speak = useCallback(async (text: string, audio?: { base64: string; contentType?: string }) => {
    const player = playerRef.current;
    if (!player) return;

    const payload: { base64: string; contentType?: string } | null = audio ?? null;

    if (!payload) {
      // No audio came with the turn (the opening line), so ask the speak route — the same
      // one the chat screen's Listen button uses.
      try {
        const response = await fetch("/api/zenitsu/speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, surface: "call" }),
        });
        if (!response.ok) {
          const errorPayload = (await response.json().catch(() => ({}))) as { error?: string };
          setVoiceState("off");
          setVoiceReason(errorPayload.error ?? null);
          setError(errorPayload.error ? `Audio unavailable: ${errorPayload.error}` : "Audio is unavailable.");
          return;
        }
        const blob = await response.blob();
        setVoiceState("on");
        setVoiceReason(null);
        await playBlob(blob);
        return;
      } catch {
        setVoiceState("off");
        setVoiceReason("The audio request did not complete.");
        return;
      }
    }

    setVoiceState("on");
    setVoiceReason(null);
    await playBlob(audioBlob(payload.base64, payload.contentType));

    /** Plays one blob, blocking the microphone while it sounds. */
    async function playBlob(blob: Blob) {
      speakingRef.current = true;
      // Pause before awaiting: recognition must not be open during the first syllable.
      controllerRef.current?.pause();
      try {
        const outcome = await player!.play(blob);
        if (!outcome.ok && outcome.reason === "blocked") {
          // Keep it, so "Enable audio" can play the reply the owner just missed.
          pendingReplyRef.current = payload ? { base64: payload.base64, contentType: payload.contentType } : null;
          setError(outcome.message);
        } else if (!outcome.ok && outcome.reason === "decode") {
          setVoiceState("off");
          setVoiceReason(outcome.message);
        }
      } finally {
        speakingRef.current = false;
        // The clock for the silence nudge counts from the moment Zenitsu stops speaking.
        lastActivityRef.current = Date.now();
        // Resume only if the call is still live; endCall has already torn everything down.
        if (!endedRef.current) controllerRef.current?.resume();
      }
    }
  }, []);

  /** Replays a reply that was blocked, once the owner has enabled audio. */
  const enableAudio = useCallback(async () => {
    const player = playerRef.current;
    if (!player) return;
    await player.unlock();
    const pending = pendingReplyRef.current;
    pendingReplyRef.current = null;
    setError(null);
    if (pending) {
      speakingRef.current = true;
      controllerRef.current?.pause();
      try {
        await player.play(audioBlob(pending.base64, pending.contentType));
      } finally {
        speakingRef.current = false;
        if (!endedRef.current) controllerRef.current?.resume();
      }
    }
  }, []);

  /**
   * The owner went quiet. After ten seconds of genuine absence Zenitsu asks once —
   * "Are you there, sir?" — and after another ten seconds of nothing the call ends
   * itself, because a line left ringing into silence is a call that never happened.
   *
   * Genuine means what it says: Zenitsu's own speaking, an in-flight answer, the
   * owner's interim speech or typing, and a muted microphone all freeze the clock, so
   * the countdown never runs while somebody is obviously mid-something. Every fact
   * the decision needs comes from state this page already tracks; the rule itself is
   * shared with the chat console through call-announcements.
   */
  useEffect(() => {
    if (state !== "live") return;
    const detector = window.setInterval(() => {
      const action = silenceAction({
        live: state === "live",
        thinking,
        speaking: speakingRef.current,
        active: Boolean(interim),
        muted: micMuted,
        nudged: silenceNudgedRef.current,
        silenceMs: Date.now() - lastActivityRef.current,
      });
      if (action.kind === "nudge") {
        silenceNudgedRef.current = true;
        lastActivityRef.current = Date.now();
        const at = startedAtRef.current ? Number(((Date.now() - startedAtRef.current) / 1000).toFixed(2)) : 0;
        setTurns((previous) => [...previous, { role: "zenitsu", text: ARE_YOU_THERE, at }]);
        // Spoken through the normal path: if audio is unavailable the failure is shown,
        // exactly like any other line, instead of a nudge the owner never hears.
        void speak(ARE_YOU_THERE);
        return;
      }
      if (action.kind === "end") {
        window.clearInterval(detector);
        setHangup(SILENCE_END_MESSAGE);
        // The server must confirm the session ended before this becomes an ended call;
        // endCall does not claim otherwise.
        void endCall("timeout");
      }
    }, 500);
    return () => window.clearInterval(detector);
  }, [state, thinking, interim, micMuted, speak, endCall]);

  const say = useCallback(
    async (text: string) => {
      const id = sessionRef.current;
      if (!id || !text.trim() || thinking) return;
      const at = startedAtRef.current ? Number(((Date.now() - startedAtRef.current) / 1000).toFixed(2)) : undefined;
      setTurns((prev) => [...prev, { role: "owner", text: text.trim(), at: at ?? 0 }]);
      setThinking(true);
      setError(null);
      // The owner just responded: the silence countdown starts here, and any previous
      // nudge no longer applies to this stretch of quiet.
      lastActivityRef.current = Date.now();
      silenceNudgedRef.current = false;
      // Defaults serve the JSON path; the stream branch replaces them with the
      // provisional-bubble lifecycle below. Declared outside `try` so a broken stream
      // can still clean up what it painted.
      let dropProvisional: () => void = () => {};
      let finalizeReply = (reply: string) => {
        setTurns((prev) => [...prev, { role: "zenitsu", text: reply, at: at ?? 0 }]);
      };
      try {
        const response = await fetch("/api/zenitsu/call/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id, text: text.trim(), atSeconds: at, stream: true }),
        });

        let payload: TurnPayload;
        let ok = response.ok;
        /** One serial playback queue: announcements and phrase chunks, never overlapping. */
        let playChain: Promise<void> = Promise.resolve();
        let chainCancelled = false;
        let audioErrorReason: string | null = null;

        if (response.ok && (response.headers.get("content-type") ?? "").includes("ndjson") && response.body) {
          // Streamed turn: `delta` paints the transcript while the model still writes,
          // `tool` drops that provisional text and announces the round, `audio_chunk`s
          // play as phrases finish synthesising — then one terminal done/error event
          // decides the turn. Anything that is not NDJSON (a guard refusal, or a proxy
          // that stripped the stream) falls through to the JSON path below.
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let announced = false;
          let final: TurnPayload | null = null;

          dropProvisional = () => {
            setTurns((prev) => prev.filter((turn) => !turn.streaming));
          };
          finalizeReply = (reply: string) => {
            setTurns((prev) => {
              let replaced = false;
              const next = prev.map((turn) => {
                if (!turn.streaming) return turn;
                replaced = true;
                return { ...turn, text: reply, streaming: false };
              });
              // No provisional bubble (the round was a tool call) — append instead.
              return replaced ? next : [...next, { role: "zenitsu", text: reply, at: at ?? 0 }];
            });
          };

          const enqueueSpeech = (work: () => Promise<void>) => {
            playChain = playChain.then(() => {
              if (chainCancelled || endedRef.current) return;
              return work();
            });
          };

          while (!final) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let lineBreak = buffer.indexOf("\n");
            while (lineBreak >= 0) {
              const line = buffer.slice(0, lineBreak).trim();
              buffer = buffer.slice(lineBreak + 1);
              lineBreak = buffer.indexOf("\n");
              if (!line) continue;
              let event: TurnPayload | null = null;
              try {
                event = JSON.parse(line) as TurnPayload;
              } catch {
                continue; // A torn line; the terminal event still decides the turn.
              }
              if (event.type === "delta" && typeof event.text === "string") {
                const piece = event.text;
                setTurns((prev) => {
                  const index = prev.findIndex((turn) => turn.streaming);
                  if (index >= 0) {
                    return prev.map((turn, i) => (i === index ? { ...turn, text: turn.text + piece } : turn));
                  }
                  return [...prev, { role: "zenitsu", text: piece, at: at ?? 0, streaming: true }];
                });
              } else if (event.type === "tool") {
                // The round resolved to tools: its provisional text never reaches the
                // final transcript (and never reached the speaker — the server holds
                // tool JSON back). Only the first round speaks an announcement; one
                // honest "one moment" covers every later wait.
                dropProvisional();
                if (!announced) {
                  announced = true;
                  const phrase = announcementForTools(event.tools ?? []);
                  if (phrase && !endedRef.current) {
                    setTurns((prev) => [...prev, { role: "zenitsu", text: phrase, at: at ?? 0 }]);
                    enqueueSpeech(() => speak(phrase));
                  }
                }
              } else if (event.type === "audio_chunk" && typeof event.audioBase64 === "string") {
                const chunk = {
                  base64: event.audioBase64,
                  contentType: event.contentType ?? "audio/mpeg",
                };
                // Queued, not awaited: the reader keeps consuming while earlier phrases
                // play — that overlap is the entire point of phrase-level TTS.
                enqueueSpeech(() => speak("", chunk));
              } else if (event.type === "audio_error") {
                audioErrorReason = event.reason ?? "Speech generation failed for this reply.";
              } else if (event.type === "done" || event.type === "error") {
                final = event;
              }
            }
          }
          if (!final) {
            chainCancelled = true;
            dropProvisional();
            throw new Error("The connection ended before Zenitsu answered.");
          }
          payload = final;
          ok = final.type !== "error";
          if (!ok) {
            chainCancelled = true;
            dropProvisional();
          }
        } else {
          payload = (await response.json().catch(() => ({}))) as TurnPayload;
        }
        setModelIndicator(
          [
            `Zenitsu is currently using: ${
              [payload.provider, payload.model].filter(Boolean).join(" — ") || payload.model || "the default model"
            }`,
            payload.fallbackUsed ? "fallback used" : null,
            payload.requested && !payload.requested.used
              ? `your saved model was not used: ${payload.requested.reason ?? "it is not eligible for this task"}`
              : null,
          ]
            .filter(Boolean)
            .join(" · "),
        );
        if (!ok) {
          if (payload.ended) {
            setError(payload.error ?? "The call ended.");
            await endCall("timeout");
            return;
          }
          throw new Error(payload.error ?? "Zenitsu could not answer.");
        }
        const reply = payload.reply ?? "";
        finalizeReply(reply);

        // Zenitsu hung up (the end_current_call tool, confirmed by the server as
        // `ended`). Stop playback, the microphone, pending audio and any recognition
        // restart at once, show why, and return before anything is spoken — a reply
        // for a call that is already over must never reach the speaker.
        if (payload.ended) {
          await endCall("owner");
          setHangup(payload.endMessage ?? "Zenitsu ended the call.");
          return;
        }

        // Drain the serial playback queue (announcements + phrase chunks) before
        // deciding what — if anything — still needs speaking. The server sends done
        // only after every phrase finished synthesising, so this returns when the
        // reply has finished being said — the moment the mic may reopen.
        await playChain;

        if (payload.voice?.streamed) {
          // Phrase chunks already played on the serial chain (or finished just now).
          // Nothing more is spoken: the reply text was said while it was generated.
          if (audioErrorReason) {
            setVoiceState("off");
            setVoiceReason(audioErrorReason);
          }
        } else if (payload.voice?.generated && payload.voice.audioBase64) {
          // Speak it — with the audio this turn already generated. Regenerating it
          // through /api/zenitsu/speak was the double-generation bug, and it also meant
          // the call could pick a different voice from the one the turn used.
          await speak(reply, {
            base64: payload.voice.audioBase64,
            contentType: payload.voice.contentType,
          });
        } else {
          setVoiceState("off");
          setVoiceReason(payload.voice?.reason ?? null);
        }
        if (payload.unavailable?.length) {
          setError(`Some data was unavailable: ${payload.unavailable.join(", ")}.`);
        }
      } catch (caught) {
        dropProvisional();
        setError(caught instanceof Error ? caught.message : "Zenitsu could not answer.");
      } finally {
        setThinking(false);
        // Whether or not anything was audible, the turn is over: the silence clock
        // starts here rather than letting a TTS failure read as an owner's absence.
        lastActivityRef.current = Date.now();
      }
    },
    [thinking, endCall, speak],
  );

  /**
   * Requests the microphone through the classifier and reports the outcome on screen.
   *
   * Extracted so answering an incoming call reuses it. A second copy would be the place a
   * future permission fix forgets to land.
   */
  const ensureMicrophone = useCallback(async () => {
    const mic = await requestMicrophone({
      hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === "function",
      isSecureContext: window.isSecureContext,
      request: async () => {
        const stream = await navigator.mediaDevices.getUserMedia({
          // Acoustic feedback suppression: without echo cancellation the speaker's
          // voice re-enters the mic and the call howls on loudspeaker.
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        const label = stream.getAudioTracks()[0]?.label ?? null;
        // Not recorded; the tracks are released at once and the recogniser opens its own
        // capture. Holding the device would light the recording indicator for nothing.
        stream.getTracks().forEach((track) => track.stop());
        return { label };
      },
      queryPermission: navigator.permissions?.query
        ? async () => {
            const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
            return status.state;
          }
        : undefined,
    });

    if (!mic.ok) {
      setMicPermission(mic.permission);
      setMicFailure(mic.failure);
      setState("idle");
      return false;
    }

    setMicPermission("granted");
    setMicFailure(null);
    setMicLabel(mic.label);
    return true;
  }, []);

  /**
   * Starts the microphone and keeps it listening for the whole call.
   *
   * The controller owns the lifecycle — start, pause while Zenitsu speaks, resume after,
   * restart when the browser ends a session, stop on hang-up. This function's job is only
   * to build it once with the page's callbacks.
   *
   * Built lazily and guarded by a ref: React StrictMode mounts effects twice, and two
   * controllers means two microphones competing for one device.
   */
  const startRecognition = useCallback(() => {
    if (controllerRef.current) {
      controllerRef.current.start();
      return;
    }

    const Ctor = detectSpeechRecognition(window);
    if (!Ctor) {
      setSpeechSupport("no");
      return;
    }

    const recognizer = new Ctor();
    const controller = createRecognitionController({
      recognizer,
      onFinal: (text) => {
        // A transcript that arrives while Zenitsu is speaking is almost certainly the
        // speaker leaking into the microphone. Dropping it here is the last line of
        // defence if a session was mid-flight when playback began.
        if (speakingRef.current) return;
        void say(text);
      },
      onInterim: setInterim,
      onListeningChange: setListening,
      onError: (failure) => {
        if (failure.fatal) {
          setMicPermission("denied");
          setMicFailure({ kind: "denied", recoverable: false, message: failure.message });
        } else {
          setError(failure.message);
        }
      },
    });

    controllerRef.current = controller;
    controller.start();
  }, [say]);

  /**
   * The microphone button.
   *
   * It must genuinely start the microphone, in every state it can be pressed:
   *
   * - no controller yet (the call never started one, or it failed) → build it and start;
   * - controller exists but the owner muted it → unmute, which is a distinct operation
   *   because `mute()` used to be permanent and `resume()` refuses while muted;
   * - controller exists and is paused for playback → resume.
   *
   * The previous version only called `resume()`, so pressing the button on a call where no
   * controller existed did nothing at all — the microphone stayed off and the only way to
   * talk was typing. That is the "I can only type now" report.
   */
  const startListening = useCallback(() => {
    setInterim("");
    setError(null);

    const controller = controllerRef.current;
    if (!controller) {
      // Nothing has been built yet. Build and start it rather than silently doing nothing.
      startRecognition();
      setMicMuted(false);
      return;
    }

    if (controller.isMuted()) {
      controller.unmute();
    } else {
      controller.resume();
    }
    setMicMuted(false);

    // If recognition is unavailable the controller cannot help, so say so instead of
    // leaving a button that appears to work.
    if (speechSupport === "no") {
      setMicFailure({
        kind: "unsupported",
        recoverable: false,
        message:
          "This browser has no speech recognition. Chrome and Edge have it; Firefox does not. You can type instead.",
      });
    }
  }, [startRecognition, speechSupport]);

  /**
   * Joins a call that Zenitsu initiated.
   *
   * The session already exists and is already ringing, so this must NOT create another one
   * — it answers the existing call and adopts it. The opening message is written by the
   * database as the first transcript turn, which is why the transcript is loaded rather
   * than emptied.
   */
  /**
   * Adopts a call the overlay already answered.
   *
   * This function used to POST `answer` — the same request the overlay had just made —
   * so by the time it ran the session had already moved to `connecting` and the database
   * refused it. The owner tapped Answer once and the call page reported "that call is no
   * longer ringing" while the session sat in `connecting` with nothing driving it.
   *
   * Now the transition belongs to the call page alone (see `answerIncoming`), and this
   * only *reads* the session it is told to open. There is one writer, so there is one
   * transition, whatever the overlay did.
   *
   * The microphone is still requested here, before anything else, because a call screen
   * that opens and then silently cannot hear you is worse than one that explains itself.
   */
  const adoptIncoming = useCallback(
    async (callId: string) => {
      setError(null);
      setMicFailure(null);
      setState("starting");
      try {
        const response = await fetch(`/api/zenitsu/call/ring?adopt=${encodeURIComponent(callId)}`, {
          cache: "no-store",
        });
        const payload = (await response.json().catch(() => ({}))) as {
          call?: {
            id: string;
            status?: string;
            openingMessage?: string | null;
            opening_message?: string | null;
          } | null;
          status?: string | null;
          error?: string;
        };

        if (!response.ok) throw new Error(payload.error ?? "That call could not be opened.");

        if (!payload.call) {
          // Exactly the cases the old code turned into a 409 with no explanation: the
          // call was answered in another tab, declined, or let expire. Say which.
          const ended = payload.status ?? "gone";
          const messages: Record<string, string> = {
            ended: "That call already ended.",
            declined: "That call was declined.",
            missed: "That call was missed — it stopped ringing before it was answered.",
            failed: "That call failed to connect.",
            gone: "That call no longer exists.",
          };
          throw new Error(messages[ended] ?? "That call is no longer available.");
        }

        const opening = payload.call.openingMessage ?? payload.call.opening_message ?? null;

        sessionRef.current = payload.call.id;
        setSessionId(payload.call.id);
        startedAtRef.current = Date.now();
        endedRef.current = false;
        setElapsed(0);
        setHangup(null);

        // The server wrote the opening line as turn 1; show it before listening.
        setTurns(opening ? [{ role: "zenitsu", text: opening, at: 0 }] : []);
        setState("live");

        // Microphone after the session is adopted, so a denied permission leaves a call
        // that can still be ended cleanly instead of one stuck in `starting`.
        const mic = await ensureMicrophone();
        if (!mic) {
          // Not fatal: text input still works, and the transcript persists. The screen
          // explains the microphone problem via micFailure.
          setState("live");
          return;
        }

        // Speak the reason for the call before listening, so the opening is not drowned
        // out by the microphone picking up the owner's first word. A TTS failure must not
        // end the call — speak() degrades to text and explains itself.
        if (opening) await speak(opening);

        // Listening starts after the opening finishes. If there was no opening, this is
        // the moment the call begins listening.
        startRecognition();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "The call could not be opened.");
        setState("idle");
      }
    },
    [ensureMicrophone, speak, startRecognition],
  );

  const startCall = useCallback(async () => {
    setError(null);
    setMicFailure(null);
    setState("starting");

    // This runs inside the Start call click, which is the only moment a browser lets us
    // unlock audio. Doing it later — when the first reply arrives — is too late, and the
    // call would be silent with an Enable-audio button on every reply.
    await playerRef.current?.unlock();

    try {
      const mic = await ensureMicrophone();
      if (!mic) return;

      const response = await fetch("/api/zenitsu/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const payload = (await response.json().catch(() => ({}))) as { session?: { id: string }; error?: string };
      if (!response.ok || !payload.session) {
        throw new Error(payload.error ?? "Could not start the call.");
      }

      sessionRef.current = payload.session.id;
      setSessionId(payload.session.id);
      startedAtRef.current = Date.now();
      endedRef.current = false;
      setElapsed(0);
      setTurns([]);
      setHangup(null);
      setState("live");

      // Greeting — the same endpoint the chat console uses, so both surfaces speak the
      // same once-per-connection opening. Generated by the brain, spoken before the
      // microphone opens, and optional: a failed greeting never blocks the call, and an
      // incoming call is not re-greeted (the opening line was written when it rang).
      try {
        const greetingResponse = await fetch("/api/zenitsu/call/greeting", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: sessionRef.current }),
        });
        if (greetingResponse.ok) {
          const greeting = (await greetingResponse.json().catch(() => ({}))) as { text?: string | null };
          if (greeting.text && !endedRef.current) {
            const line = greeting.text;
            setTurns((previous) => (previous.length > 0 ? previous : [{ role: "zenitsu", text: line, at: 0 }]));
            await speak(line);
          }
        }
      } catch {
        // Optional by design: the call starts with or without an opening line.
      }
      if (endedRef.current) return;

      startRecognition();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the call.");
      setState("idle");
    }
  }, [ensureMicrophone, speak, startRecognition]);

  // An incoming call arrives here as ?accept=<id>, already answered by the overlay. This
  // only adopts it; see adoptIncoming for why it must not answer again.
  //
  // The guard is a ref rather than state because React StrictMode mounts effects twice in
  // development, and two adoptions would each request the microphone. It also means a
  // re-render with the same id cannot re-open a call the owner already closed.
  const adoptedRef = useRef(false);
  useEffect(() => {
    if (!acceptId || adoptedRef.current) return;
    if (!/^[0-9a-f-]{36}$/i.test(acceptId)) return;
    adoptedRef.current = true;
    void adoptIncoming(acceptId);
  }, [acceptId, adoptIncoming]);

  // Leaving the page must not leave a session open, a microphone held, or a reply playing.
  useEffect(() => {
    return () => {
      controllerRef.current?.stop();
      playerRef.current?.stop();
      const id = sessionRef.current;
      if (id && !endedRef.current) {
        void fetch("/api/zenitsu/call", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id, reason: "network" }),
          keepalive: true,
        }).catch(() => {});
      }
    };
  }, []);

  const clock = `${String(Math.floor(elapsed / 60)).padStart(2, "0")}:${String(elapsed % 60).padStart(2, "0")}`;
  const remaining = Math.max(0, MAX_CALL_SECONDS - elapsed);

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">ZENITSU</div>
          <h1>Call</h1>
          <p>Speak to Zenitsu. Same assistant, same data, same limits.</p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Link className="button" href="/zenitsu/call/history">
            <History size={16} /> Past calls
          </Link>
          <Link className="button" href="/zenitsu">
            <ArrowLeft size={16} /> Back to chat
          </Link>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
          <div
            className="pill"
            style={{ fontVariantNumeric: "tabular-nums", minWidth: 74, justifyContent: "center" }}
            aria-live="polite"
          >
            {clock}
          </div>

          {state === "idle" && (
            <button className="button primary" onClick={() => void startCall()}>
              <PhoneCall size={16} /> Start call
            </button>
          )}
          {state === "starting" && (
            <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
              <Loader2 size={16} className="spin" /> Connecting…
            </span>
          )}
          {state === "live" && (
            <>
              {/* Two controls, deliberately separate: the speaker is about hearing
                  Zenitsu, the microphone is about being heard. */}
              <button
                className={playback.speakerOn ? "button" : "button danger"}
                onClick={() => {
                  const next = !playback.speakerOn;
                  playerRef.current?.setMuted(!next);
                  if (!next) playerRef.current?.stop();
                }}
                aria-pressed={playback.speakerOn}
                title={playback.speakerOn ? "Mute Zenitsu's voice" : "Unmute Zenitsu's voice"}
              >
                {playback.speakerOn ? <Volume2 size={16} /> : <VolumeX size={16} />}
                {playback.speakerOn ? "Speaker on" : "Speaker off"}
              </button>

              <button
                className={micMuted || !listening ? "button" : "button primary"}
                onClick={() => {
                  if (micMuted || !listening) {
                    startListening();
                  } else {
                    controllerRef.current?.mute();
                    setMicMuted(true);
                  }
                }}
                disabled={speechSupport !== "yes"}
                aria-pressed={listening && !micMuted}
                title={speechSupport === "no" ? "This browser has no speech recognition" : undefined}
              >
                {listening && !micMuted ? <Mic size={16} /> : <MicOff size={16} />}
                {listening && !micMuted ? "Listening" : "Mic off"}
              </button>
              <button className="button danger" onClick={() => void endCall("owner")}>
                <PhoneOff size={16} /> End call
              </button>
              {modelIndicator && (
                <span
                  style={{ fontSize: 11.5, opacity: 0.65 }}
                  title="The model that actually answered the last turn — requested vs actual"
                >
                  {modelIndicator}
                </span>
              )}
              <span style={{ fontSize: 12.5, opacity: 0.65 }}>
                {remaining > 60 ? `${Math.ceil(remaining / 60)} min left` : `${remaining}s left`}
              </span>
            </>
          )}
          {state === "ending" && (
            <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
              <Loader2 size={16} className="spin" /> Ending…
            </span>
          )}
          {state === "ended" && (
            <>
              <span className="pill">Call ended</span>
              {hangup && <span style={{ fontSize: 13, opacity: 0.85 }}>{hangup}</span>}
              <button className="button" onClick={() => void startCall()}>
                <PhoneCall size={16} /> Start again
              </button>
            </>
          )}
        </div>

        {/* Capability and caveats, stated before the owner relies on them. */}
        <div style={{ marginTop: 14, fontSize: 12.5, lineHeight: 1.6, opacity: 0.78 }}>
          {speechSupport === "no" && (
            <p style={{ margin: 0, color: "#f0b443" }}>
              <AlertTriangle size={13} style={{ verticalAlign: "-2px" }} /> This browser has no speech recognition. You
              can type your side of the call below; Zenitsu&apos;s answers still work.
            </p>
          )}
          {micFailure && (
            <p style={{ margin: 0, color: "#f0b443" }}>
              <AlertTriangle size={13} style={{ verticalAlign: "-2px" }} /> {micFailure.message}
              {micFailure.recoverable && (
                <button
                  className="button"
                  style={{ marginLeft: 10, padding: "2px 10px", fontSize: 12 }}
                  onClick={() => void startCall()}
                  disabled={state === "starting"}
                >
                  Try again
                </button>
              )}
            </p>
          )}
          {state === "idle" && micPermission === "prompt" && <p style={{ margin: 0 }}>{micAdvice("prompt").text}</p>}
          {micPermission === "denied" && !micFailure && (
            <p style={{ margin: 0, color: "#f0b443" }}>
              <AlertTriangle size={13} style={{ verticalAlign: "-2px" }} /> {micAdvice("denied").text}
            </p>
          )}
          {micPermission === "granted" && micLabel && <p style={{ margin: 0 }}>Using {micLabel}.</p>}
          {/* The live state of the conversation, so the cycle is visible rather than
              inferred from a spinner. */}
          {state === "live" && (
            <p style={{ margin: 0 }} aria-live="polite">
              {playback.playing
                ? "Zenitsu is speaking — the microphone is paused so it cannot hear itself."
                : thinking
                  ? "Zenitsu is thinking…"
                  : listening
                    ? "Listening. Speak normally; it will pick up when you pause."
                    : micMuted
                      ? "Microphone off. Tap Mic off to listen again."
                      : "Microphone is starting…"}
            </p>
          )}
          {voiceState === "off" && (
            <p style={{ margin: 0 }}>
              Audio replies are off{voiceReason ? `: ${voiceReason}` : ""} — answers appear as text.
            </p>
          )}
          {playback.blocked && (
            <p style={{ margin: 0, color: "#f0b443" }}>
              <AlertTriangle size={13} style={{ verticalAlign: "-2px" }} /> This browser blocked audio.{" "}
              <button
                className="button"
                style={{ marginLeft: 8, padding: "2px 10px", fontSize: 12 }}
                onClick={() => void enableAudio()}
              >
                Enable audio
              </button>
            </p>
          )}
          <p style={{ margin: "6px 0 0" }}>{CALL_TRANSPORT_NOTE}</p>
        </div>
      </div>

      {error && (
        <div className="notice" style={{ marginBottom: 16 }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      )}

      <div className="card" style={{ minHeight: 260 }}>
        {turns.length === 0 && state !== "live" && (
          <div style={{ opacity: 0.7, fontSize: 13.5, lineHeight: 1.7 }}>
            {CALL_DISCLOSURES.map((line) => (
              <p key={line} style={{ margin: "0 0 6px" }}>
                · {line}
              </p>
            ))}
          </div>
        )}

        {turns
          .filter((turn) => turn.role === "owner" || showWritten)
          .map((turn, index) => (
            <div
              key={`${turn.role}-${index}`}
              style={{
                margin: "0 0 14px",
                paddingLeft: 12,
                borderLeft: `2px solid ${turn.role === "owner" ? "#4c7bf0" : "#2f9e6e"}`,
              }}
            >
              <div style={{ fontSize: 11.5, letterSpacing: "0.06em", opacity: 0.6, textTransform: "uppercase" }}>
                {turn.role === "owner" ? "You" : "Zenitsu"} · {Math.floor(turn.at)}s
              </div>
              <p style={{ margin: "4px 0 0", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{turn.text}</p>
            </div>
          ))}

        {state === "live" && !showWritten && turns.some((turn) => turn.role === "zenitsu") && (
          <p style={{ margin: "0 0 14px", opacity: 0.55, fontSize: 12.5, fontStyle: "italic" }}>
            Written responses are hidden during calls (your setting). ZENITSU is still speaking.
          </p>
        )}

        {interim && <p style={{ margin: "0 0 14px", opacity: 0.55, fontStyle: "italic" }}>{interim}…</p>}
        {thinking && (
          <p style={{ margin: 0, opacity: 0.7, display: "flex", gap: 8, alignItems: "center" }}>
            <Loader2 size={14} className="spin" /> Zenitsu is reading the records…
          </p>
        )}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <label htmlFor="call-typed" style={{ fontSize: 12.5, opacity: 0.75 }}>
          Type instead — used when speech is unavailable, or when a figure must be exact
        </label>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input
            id="call-typed"
            className="input"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && typed.trim() && state === "live") {
                void say(typed);
                setTyped("");
              }
            }}
            placeholder={state === "live" ? "Ask something…" : "Start a call first"}
            disabled={state !== "live" || thinking}
          />
          <button
            className="button primary"
            onClick={() => {
              void say(typed);
              setTyped("");
            }}
            disabled={state !== "live" || thinking || !typed.trim()}
          >
            {thinking ? <Loader2 size={16} className="spin" /> : <Volume2 size={16} />} Send
          </button>
        </div>
      </div>

      <audio ref={audioRef} style={{ display: "none" }} />

      {sessionId && (
        <p style={{ marginTop: 12, fontSize: 11.5, opacity: 0.45 }}>
          Session {sessionId.slice(0, 8)} · turns are stored with their origin so a browser transcript is never
          presented as server-verified
        </p>
      )}
    </>
  );
}
