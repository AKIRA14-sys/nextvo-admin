"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CornerDownLeft, Loader2, Mic, MicOff, Phone, PhoneOff, Volume2, VolumeX } from "lucide-react";
import { audioBlob, createCallPlayer, type CallPlayer, type PlaybackState } from "@/lib/call-audio";
import {
  createRecognitionController,
  detectSpeechRecognition,
  type RecognitionController,
  type SpeechRecognitionCtor,
} from "@/lib/call-recognition";
import { requestMicrophone, type MicFailure, type MicPermission } from "@/lib/microphone";
import { ARE_YOU_THERE, SILENCE_END_MESSAGE, announcementForTools, silenceAction } from "@/lib/call-announcements";

/**
 * The ZENITSU call console, embedded in the assistant's chat page.
 *
 * Design rules, all of them deliberate:
 *
 * 1. **Nothing starts itself.** A page load never places a call. The green button is the
 *    only thing that starts one, and the red button is the only thing that ends or
 *    declines one. There is no timer, no effect and no auto-answer behind either.
 * 2. **Every state is explicit.** Idle, Connecting, Ringing, Connected, Listening,
 *    Speaking, Reconnecting, Ended and Failed each have their own label, so the screen
 *    never says "…" while something is happening.
 * 3. **Same engine as the call page.** This uses the same player, the same recogniser
 *    and the same endpoints as `/zenitsu/call` — a second call implementation would be
 *    the place a fix forgets to land.
 * 4. **The written-response setting is honoured.** When the owner has switched off
 *    "Show written responses during calls", Zenitsu's transcript lines are not rendered
 *    during a call. Controls, statuses, the owner's own words and every error message
 *    stay visible regardless — the setting governs prose, nothing else.
 */

export type CallConsoleState =
  "idle" | "connecting" | "ringing" | "connected" | "listening" | "speaking" | "reconnecting" | "ended" | "failed";

const STATE_LABELS: Record<CallConsoleState, string> = {
  idle: "Ready to call",
  connecting: "Connecting…",
  ringing: "Ringing…",
  connected: "Connected",
  listening: "Listening",
  speaking: "Speaking",
  reconnecting: "Reconnecting…",
  ended: "Call ended",
  failed: "Call failed",
};

const STATE_TONES: Record<CallConsoleState, string> = {
  idle: "#8b93a7",
  connecting: "#e8b73c",
  ringing: "#e8b73c",
  connected: "#4c7bf0",
  listening: "#2f9e6e",
  speaking: "#2f9e6e",
  reconnecting: "#e8b73c",
  ended: "#8b93a7",
  failed: "#e05252",
};

/** How a call ends, for the PATCH that records the reason. Matches the route's enum. */
type EndReason = "owner" | "timeout" | "network" | "error";

type ConsoleTurn = {
  role: "owner" | "zenitsu";
  text: string;
  at: number;
  /** Provisional bubble from streamed deltas: dropped by `tool`, replaced by `done`. */
  streaming?: boolean;
};

type SpeechSupport = "unknown" | "yes" | "no";

export default function CallConsole() {
  const [state, setState] = useState<CallConsoleState>("idle");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<ConsoleTurn[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [thinking, setThinking] = useState(false);
  const [interim, setInterim] = useState<string | null>(null);
  const [typed, setTyped] = useState("");

  const [micMuted, setMicMuted] = useState(false);
  const [micPermission, setMicPermission] = useState<MicPermission>("unknown");
  const [micFailure, setMicFailure] = useState<MicFailure | null>(null);
  const [micLabel, setMicLabel] = useState<string | null>(null);
  const [speechSupport, setSpeechSupport] = useState<SpeechSupport>("unknown");

  const [playback, setPlayback] = useState<PlaybackState>({ playing: false, speakerOn: true, blocked: false });
  const [voiceState, setVoiceState] = useState<"unknown" | "on" | "off">("unknown");
  const [voiceReason, setVoiceReason] = useState<string | null>(null);

  /** Owner preference read once from settings storage; true means "show the prose". */
  const [showWritten, setShowWritten] = useState(true);

  const playerRef = useRef<CallPlayer | null>(null);
  const controllerRef = useRef<RecognitionController | null>(null);
  const sessionRef = useRef<string | null>(null);
  const startedAtRef = useRef<number>(0);
  const endedRef = useRef(true);
  const speakingRef = useRef(false);
  /**
   * Silence bookkeeping for the "are you there" nudge — refs so a re-render cannot
   * restart the countdown. Shared rule with the call page through call-announcements.
   */
  const lastActivityRef = useRef<number>(Date.now());
  const silenceNudgedRef = useRef(false);
  const pendingReplyRef = useRef<{ base64: string; contentType?: string } | null>(null);
  const showWrittenRef = useRef(true);
  const stateRef = useRef<CallConsoleState>("idle");
  const adoptedRef = useRef(false);

  const setStateBoth = useCallback((next: CallConsoleState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  // -------------------------------------------------------------------------------------
  // Settings: the written-response preference, read server-side once per page load.
  // -------------------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/zenitsu/settings", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as {
          settings?: { showWrittenResponsesDuringCalls?: boolean };
        };
        const value = payload.settings?.showWrittenResponsesDuringCalls;
        if (!cancelled && typeof value === "boolean") {
          showWrittenRef.current = value;
          setShowWritten(value);
        }
      } catch {
        // A failed settings read must not block the console: default stays "on",
        // which is what the owner gets with no configuration at all.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // -------------------------------------------------------------------------------------
  // Player: built once. unlock() must happen inside the Start-call click, so the first
  // reply is not blocked by the browser's autoplay policy.
  // -------------------------------------------------------------------------------------
  useEffect(() => {
    const player = createCallPlayer({
      // One state object covers playing, muted speaker and blocked autoplay.
      onState: (next) => setPlayback(next),
    });
    playerRef.current = player;
    return () => {
      player.stop();
      playerRef.current = null;
    };
  }, []);

  // Speech support is detected, never assumed: Firefox has none, and a button that
  // appears to listen while nothing listens is a lie by omission.
  useEffect(() => {
    const Ctor: SpeechRecognitionCtor | null = detectSpeechRecognition(window);
    setSpeechSupport(Ctor ? "yes" : "no");
  }, []);

  // -------------------------------------------------------------------------------------
  // Timer — only while a session actually exists. `startedAtRef` is set the moment the
  // session id is, so the clock can never count up from the epoch.
  // -------------------------------------------------------------------------------------
  useEffect(() => {
    if (!sessionId) return;
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [sessionId]);

  // -------------------------------------------------------------------------------------
  // Microphone + recogniser
  // -------------------------------------------------------------------------------------
  const ensureMicrophone = useCallback(async (): Promise<boolean> => {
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
        // Released at once: the recogniser opens its own capture, and holding the device
        // would show a recording indicator for nothing.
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
      return false;
    }
    setMicPermission("granted");
    setMicFailure(null);
    setMicLabel(mic.label);
    return true;
  }, []);

  /** Kept in a ref so the recogniser callback always sees the latest `say`. */
  const sayRef = useRef<((text: string) => Promise<void>) | null>(null);

  const startRecognition = useCallback(() => {
    if (controllerRef.current) {
      controllerRef.current.resume();
      setMicMuted(false);
      return;
    }
    const Ctor: SpeechRecognitionCtor | null = detectSpeechRecognition(window);
    if (!Ctor) {
      setSpeechSupport("no");
      setMicFailure({
        kind: "unsupported",
        recoverable: false,
        message:
          "This browser has no speech recognition. Chrome and Edge have it; Firefox does not. You can type instead.",
      });
      return;
    }
    setSpeechSupport("yes");

    // The recogniser is constructed here; the controller owns its lifecycle — start,
    // pause while Zenitsu speaks, resume after, restart when a session ends.
    const recognizer = new Ctor();
    const controller = createRecognitionController({
      recognizer,
      onInterim: (text) => setInterim(text || null),
      onFinal: (text) => {
        setInterim(null);
        if (!text.trim()) return;
        if (speakingRef.current) return;
        void sayRef.current?.(text.trim());
      },
      onError: (failure) => {
        // Mapped explicitly rather than computed: MicFailure is a discriminated union,
        // and a `kind` of union type with a separate `recoverable` boolean does not
        // narrow — each branch states its own shape.
        if (failure.code === "not-allowed" || failure.code === "service-not-allowed") {
          setMicFailure({ kind: "denied", recoverable: false, message: failure.message });
        } else if (failure.code === "audio-capture") {
          setMicFailure({ kind: "no-device", recoverable: false, message: failure.message });
        } else {
          // The controller only reports the three codes above as fatal, so anything
          // reaching this branch is recoverable — the recogniser will restart itself.
          setMicFailure({ kind: "unknown", recoverable: true, message: failure.message });
        }
        if (failure.fatal) {
          setMicMuted(true);
          if (!endedRef.current) setStateBoth("connected");
        }
      },
    });
    controllerRef.current = controller;
    controller.start();
    setMicMuted(false);
  }, [setStateBoth]);

  const stopEverything = useCallback((reason: EndReason) => {
    controllerRef.current?.stop();
    controllerRef.current = null;
    void playerRef.current?.stop();
    speakingRef.current = false;
    pendingReplyRef.current = null;
    setInterim(null);
    endedRef.current = true;
    return reason;
  }, []);

  const endCall = useCallback(
    async (reason: EndReason) => {
      const id = sessionRef.current;
      setStateBoth("ended");
      const cleaned = stopEverything(reason);
      if (id) {
        void fetch("/api/zenitsu/call", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id, reason: cleaned }),
          keepalive: true,
        }).catch(() => {});
      }
      sessionRef.current = null;
      setSessionId(null);
    },
    [setStateBoth, stopEverything],
  );

  // Leaving the page must not leave a session open, a microphone held, or audio playing.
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

  // -------------------------------------------------------------------------------------
  // Speaking one reply
  // -------------------------------------------------------------------------------------
  const speak = useCallback(
    async (text: string, audio?: { base64: string; contentType?: string }) => {
      const player = playerRef.current;
      if (!player) return;
      const payload = audio ?? null;

      if (!payload) {
        // No audio came with this line (the opening), so ask the speak route — the same
        // provider and voice configuration the turn route uses.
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

      async function playBlob(blob: Blob) {
        // Read fresh: the player is owned by the effect above and may already be gone if
        // the component unmounted mid-speech.
        const activePlayer = playerRef.current;
        if (!activePlayer) return;
        speakingRef.current = true;
        // State first: the screen must say "Speaking" before the first syllable.
        if (!endedRef.current) setStateBoth("speaking");
        // Pause before awaiting: recognition must not be open during playback.
        controllerRef.current?.pause();
        try {
          const outcome = await activePlayer.play(blob);
          if (!outcome.ok && outcome.reason === "blocked") {
            // Keep the audio so "Enable audio" can play the reply the owner missed.
            pendingReplyRef.current = payload ? { base64: payload.base64, contentType: payload.contentType } : null;
            setPlayback((prev) => ({ ...prev, blocked: true }));
          } else if (!outcome.ok && outcome.reason === "decode") {
            setVoiceState("off");
            setVoiceReason(outcome.message);
          }
        } finally {
          speakingRef.current = false;
          // The silence nudge counts from the moment Zenitsu stops speaking.
          lastActivityRef.current = Date.now();
          if (!endedRef.current) {
            controllerRef.current?.resume();
            setStateBoth("listening");
          }
        }
      }
    },
    [setStateBoth],
  );

  const enableAudio = useCallback(async () => {
    const player = playerRef.current;
    if (!player) return;
    await player.unlock();
    setPlayback((prev) => ({ ...prev, blocked: false }));
    const pending = pendingReplyRef.current;
    pendingReplyRef.current = null;
    if (pending) await speak("", { base64: pending.base64, contentType: pending.contentType });
  }, [speak]);

  // -------------------------------------------------------------------------------------
  // One owner utterance → one reply. A network failure reconnects once before giving up.
  // -------------------------------------------------------------------------------------
  const say = useCallback(
    async (text: string) => {
      const id = sessionRef.current;
      if (!id || !text.trim() || thinking) return;

      const at = startedAtRef.current ? Number(((Date.now() - startedAtRef.current) / 1000).toFixed(2)) : 0;
      setTurns((prev) => [...prev, { role: "owner", text: text.trim(), at }]);
      setThinking(true);
      setError(null);
      // The owner just responded: the silence countdown starts here, and any previous
      // nudge no longer applies to this stretch of quiet.
      lastActivityRef.current = Date.now();
      silenceNudgedRef.current = false;

      // Defaults serve the JSON path; the stream branch replaces them with the
      // provisional-bubble lifecycle. Declared here so a broken stream can still
      // clean up what it painted.
      let dropProvisional: () => void = () => {};
      let finalizeReply = (reply: string) => {
        setTurns((prev) => [...prev, { role: "zenitsu", text: reply, at }]);
      };

      const attempt = async (): Promise<Response> =>
        fetch("/api/zenitsu/call/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id, text: text.trim(), atSeconds: at, stream: true }),
        });

      try {
        let response: Response;
        try {
          response = await attempt();
        } catch {
          // A dropped connection mid-call is the one case where "Reconnecting" is the
          // honest label. One retry; if that fails too, the call is over.
          setStateBoth("reconnecting");
          await new Promise((resolve) => setTimeout(resolve, 700));
          response = await attempt();
        }

        type TurnEvent = {
          type?: string;
          tools?: string[];
          /** A `delta` event carries a fragment of provisional reply text. */
          text?: string;
          reply?: string;
          error?: string;
          voice?: {
            generated: boolean;
            reason?: string;
            audioBase64?: string;
            contentType?: string;
            /** Streamed turns speak phrase chunks; the full reply must not be spoken twice. */
            streamed?: boolean;
            chunks?: number;
          };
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
        let payload: TurnEvent;
        let ok = response.ok;
        /** One serial playback queue: announcements and phrase chunks, never overlapping. */
        let playChain: Promise<void> = Promise.resolve();
        let chainCancelled = false;
        let audioErrorReason: string | null = null;

        if (response.ok && (response.headers.get("content-type") ?? "").includes("ndjson") && response.body) {
          // Streamed turn: `delta` paints the transcript while the model still writes,
          // `tool` drops that provisional text and announces the round, `audio_chunk`s
          // play as phrases finish synthesising — then one terminal done/error event
          // decides the turn. Non-NDJSON responses take the JSON path below.
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let announced = false;
          let final: TurnEvent | null = null;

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
              return replaced ? next : [...next, { role: "zenitsu", text: reply, at }];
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
              let event: TurnEvent | null = null;
              try {
                event = JSON.parse(line) as TurnEvent;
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
                  return [...prev, { role: "zenitsu", text: piece, at, streaming: true }];
                });
              } else if (event.type === "tool") {
                // The round resolved to tools: its provisional text never reaches the
                // final transcript (and never reached the speaker — the server holds
                // tool JSON back). Only the first round speaks an announcement.
                dropProvisional();
                if (!announced) {
                  announced = true;
                  const phrase = announcementForTools(event.tools ?? []);
                  if (phrase && !endedRef.current) {
                    setTurns((prev) => [...prev, { role: "zenitsu", text: phrase, at }]);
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
          payload = (await response.json().catch(() => ({}))) as TurnEvent;
        }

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

        // Zenitsu hung up (the server confirmed the session ended): stop playback, the
        // microphone, pending audio and any recognition restart at once, show why, and
        // return before anything is spoken — no further voice for a call that is over.
        if (payload.ended) {
          await endCall("owner");
          setError(payload.endMessage ?? "Zenitsu ended the call.");
          return;
        }

        // Drain the serial playback queue (announcements + phrase chunks) before
        // deciding what — if anything — still needs speaking. The server sends done
        // only after every phrase finished synthesising, so this returns when the
        // reply has finished being said — the moment the mic may reopen.
        await playChain;

        if (payload.voice?.streamed) {
          // Phrase chunks already played on the serial chain. Nothing more is spoken:
          // the reply text was said while it was generated.
          if (audioErrorReason) {
            setVoiceState("off");
            setVoiceReason(audioErrorReason);
            setStateBoth("listening");
          }
        } else if (payload.voice?.generated && payload.voice.audioBase64) {
          await speak(reply, { base64: payload.voice.audioBase64, contentType: payload.voice.contentType });
        } else {
          setVoiceState("off");
          setVoiceReason(payload.voice?.reason ?? null);
          setStateBoth("listening");
        }
        if (payload.unavailable?.length) {
          setError(`Some data was unavailable: ${payload.unavailable.join(", ")}.`);
        }
      } catch (caught) {
        dropProvisional();
        setError(caught instanceof Error ? caught.message : "Zenitsu could not answer.");
        if (!endedRef.current) setStateBoth("listening");
      } finally {
        setThinking(false);
        // Whether or not anything was audible, the turn is over: the silence clock
        // starts here rather than letting a TTS failure read as an owner's absence.
        lastActivityRef.current = Date.now();
      }
    },
    [endCall, setStateBoth, speak, thinking],
  );
  sayRef.current = say;

  /**
   * The owner went quiet. After ten seconds of genuine absence Zenitsu asks once —
   * "Are you there, sir?" — and after another ten seconds of nothing the call ends
   * itself. Zenitsu's own voice, an in-flight answer, interim speech and a muted
   * microphone all freeze the countdown, so it measures real absence only. The rule
   * is shared with the call page through call-announcements.
   */
  useEffect(() => {
    const live = state === "connected" || state === "listening" || state === "speaking";
    if (!live) return;
    const detector = window.setInterval(() => {
      const action = silenceAction({
        live,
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
        setTurns((prev) => [...prev, { role: "zenitsu", text: ARE_YOU_THERE, at }]);
        // Spoken through the normal path, so a TTS failure is shown like any other line.
        void speak(ARE_YOU_THERE);
        return;
      }
      if (action.kind === "end") {
        window.clearInterval(detector);
        setError(SILENCE_END_MESSAGE);
        // The server must confirm the session ended before this becomes an ended call.
        void endCall("timeout");
      }
    }, 500);
    return () => window.clearInterval(detector);
  }, [state, thinking, interim, micMuted, speak, endCall]);

  // -------------------------------------------------------------------------------------
  // Green button: the one and only way a call begins.
  // -------------------------------------------------------------------------------------
  const startCall = useCallback(async () => {
    setError(null);
    setMicFailure(null);
    setVoiceReason(null);
    setTurns([]);
    setElapsed(0);
    setStateBoth("connecting");

    // Inside the click, which is the only moment a browser lets us unlock audio.
    await playerRef.current?.unlock();

    try {
      const mic = await ensureMicrophone();
      if (!mic) {
        setStateBoth("failed");
        return;
      }

      const response = await fetch("/api/zenitsu/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        session?: { id: string; status?: string };
        error?: string;
      };
      if (!response.ok || !payload.session) {
        throw new Error(payload.error ?? "Could not start the call.");
      }

      sessionRef.current = payload.session.id;
      setSessionId(payload.session.id);
      startedAtRef.current = Date.now();
      endedRef.current = false;

      // An owner-started session begins as 'connecting'; a session Zenitsu originated
      // (an event call) is 'ringing' until it is answered. The screen says which.
      setStateBoth(payload.session.status === "ringing" ? "ringing" : "connecting");
      setStateBoth("connected");

      // The greeting: generated by the same brain as every other turn, returned here
      // as text so this screen speaks it through the same speak path as a reply, and
      // already stored as the call's first transcript line (the endpoint is
      // idempotent — a retry replays, it never appends a second greeting). It plays
      // before the microphone opens so it cannot be heard as the owner's speech.
      // Every failure path falls through to listening: a greeting is optional, the
      // call is not.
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
        // Network blip on a courtesy: the call continues to listening either way.
      }
      if (endedRef.current) return;

      startRecognition();
      if (!endedRef.current) setStateBoth("listening");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the call.");
      stopEverything("error");
      setStateBoth("failed");
      sessionRef.current = null;
      setSessionId(null);
    }
  }, [ensureMicrophone, setStateBoth, speak, startRecognition, stopEverything]);

  /**
   * Adopts a call that is already ringing — reached by opening this page with
   * `?accept=<id>`, which is how you land here after answering an incoming call.
   *
   * This never *starts* a call: the session already exists and this only reads it,
   * speaks the opening line the ring flow wrote and begins listening. Ending or
   * declining remains the red button, as everywhere else.
   */
  const adoptIncoming = useCallback(
    async (callId: string) => {
      setError(null);
      setMicFailure(null);
      setStateBoth("connecting");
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
        setTurns(opening ? [{ role: "zenitsu", text: opening, at: 0 }] : []);
        setStateBoth(payload.call.status === "ringing" ? "ringing" : "connecting");

        const mic = await ensureMicrophone();
        setStateBoth("connected");
        // The opening is spoken before the microphone opens its recogniser, so the
        // greeting is not picked up and sent straight back as the owner's speech.
        if (opening) await speak(opening);
        if (!mic) return;

        startRecognition();
        if (!endedRef.current) setStateBoth("listening");
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "The call could not be opened.");
        setStateBoth("failed");
      }
    },
    [ensureMicrophone, setStateBoth, speak, startRecognition],
  );

  // An incoming call answered elsewhere can be opened here with ?accept=<id>. The guard
  // is a ref because StrictMode mounts effects twice: one adoption, not two.
  useEffect(() => {
    if (adoptedRef.current) return;
    const accept = new URLSearchParams(window.location.search).get("accept");
    if (!accept || !/^[0-9a-f-]{36}$/i.test(accept)) return;
    adoptedRef.current = true;
    void adoptIncoming(accept);
  }, [adoptIncoming]);

  // -------------------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------------------
  const toggleMic = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) {
      startRecognition();
      return;
    }
    if (controller.isMuted()) {
      controller.unmute();
      setMicMuted(false);
      if (!endedRef.current && !speakingRef.current) setStateBoth("listening");
      return;
    }
    controller.pause();
    setMicMuted(true);
    if (!endedRef.current) setStateBoth("connected");
  }, [setStateBoth, startRecognition]);

  const toggleSpeaker = useCallback(() => {
    const next = !playback.speakerOn;
    setPlayback((prev) => ({ ...prev, speakerOn: next }));
    // Muting is not stopping: the reply keeps its place and resumes audibly.
    playerRef.current?.setMuted(!next);
  }, [playback.speakerOn]);

  const submitTyped = useCallback(() => {
    const text = typed.trim();
    if (!text || state === "idle" || state === "ended" || state === "failed") return;
    setTyped("");
    void say(text);
  }, [say, state, typed]);

  // -------------------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------------------
  // A session exists → a call can be spoken into and ended. Before that (Idle,
  // Connecting, or the Failed/Ended screens) only the green button applies.
  const hasSession = sessionId !== null;
  const live = hasSession && state !== "ended" && state !== "failed";
  // The transcript setting governs Zenitsu's prose only — never the owner's words,
  // never a status, never an error.
  const visibleTurns = turns.filter((turn) => turn.role === "owner" || showWritten);
  const clock = `${String(Math.floor(elapsed / 60)).padStart(2, "0")}:${String(elapsed % 60).padStart(2, "0")}`;

  return (
    <section aria-label="ZENITSU call console" style={{ display: "grid", gap: 14 }}>
      <div className="card" style={{ display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap" }}>
        {/* Identity: the real portrait, the real name, and the state in words. */}
        <img
          src="/zenitsu-avatar-256.png"
          alt="ZENITSU"
          width={56}
          height={56}
          style={{ borderRadius: "50%", objectFit: "cover", border: "2px solid rgba(255,255,255,0.14)" }}
        />
        <div style={{ flex: "1 1 180px", minWidth: 160 }}>
          <div style={{ fontSize: 11.5, letterSpacing: "0.14em", opacity: 0.6 }}>ZENITSU</div>
          <div style={{ fontSize: 17, fontWeight: 650, marginTop: 2 }}>
            {STATE_LABELS[state]}
            {live && (
              <span style={{ marginLeft: 10, fontVariantNumeric: "tabular-nums", opacity: 0.7, fontWeight: 500 }}>
                {clock}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, fontSize: 12.5, opacity: 0.75 }}>
            <span
              aria-hidden
              style={{
                width: 9,
                height: 9,
                borderRadius: "50%",
                background: STATE_TONES[state],
                display: "inline-block",
              }}
            />
            {micLabel
              ? `Microphone: ${micLabel}`
              : micPermission === "granted"
                ? "Microphone ready"
                : "Microphone not requested yet"}
          </div>
        </div>

        {/* Controls: green starts, red ends or declines. Nothing starts on its own. */}
        <div style={{ display: "flex", gap: 10 }}>
          {!hasSession && (
            <button
              type="button"
              className="button primary"
              onClick={() => void startCall()}
              disabled={state === "connecting"}
              style={{
                background: "#2f9e6e",
                borderColor: "#2f9e6e",
                display: "inline-flex",
                gap: 8,
                alignItems: "center",
                padding: "10px 18px",
                fontSize: 15,
                fontWeight: 650,
              }}
            >
              <Phone size={17} />
              {state === "connecting"
                ? "Starting…"
                : state === "ended" || state === "failed"
                  ? "Call again"
                  : "Start call"}
            </button>
          )}
          {hasSession && (
            <>
              <button
                type="button"
                onClick={toggleMic}
                className="button"
                title={micMuted ? "Microphone off — tap to unmute" : "Microphone on — tap to mute"}
                style={{ display: "inline-flex", gap: 8, alignItems: "center", padding: "10px 14px" }}
              >
                {micMuted ? <MicOff size={17} /> : <Mic size={17} />}
                {micMuted ? "Mic off" : "Mic on"}
              </button>
              <button
                type="button"
                onClick={toggleSpeaker}
                className="button"
                title={playback.speakerOn ? "Speaker on — tap to mute" : "Speaker off — tap to unmute"}
                style={{ display: "inline-flex", gap: 8, alignItems: "center", padding: "10px 14px" }}
              >
                {playback.speakerOn ? <Volume2 size={17} /> : <VolumeX size={17} />}
                {playback.speakerOn ? "Speaker on" : "Speaker off"}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => void endCall("owner")}
                style={{
                  background: "#e05252",
                  borderColor: "#e05252",
                  color: "#fff",
                  display: "inline-flex",
                  gap: 8,
                  alignItems: "center",
                  padding: "10px 18px",
                  fontSize: 15,
                  fontWeight: 650,
                }}
              >
                <PhoneOff size={17} />
                {state === "ringing" ? "Decline" : "End call"}
              </button>
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="notice" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      )}

      {playback.blocked && (
        <div className="notice">
          <button type="button" className="button" onClick={() => void enableAudio()}>
            Enable audio
          </button>
          <span style={{ marginLeft: 10, fontSize: 13.5 }}>
            The browser blocked playback. Tap to hear the reply you missed.
          </span>
        </div>
      )}

      {micFailure && (
        <div className="notice" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
          <AlertTriangle size={16} />
          <div>{micFailure.message}</div>
        </div>
      )}

      {/* Transcript. Zenitsu's lines are hidden only when the owner's setting says so;
          the owner's own words, every status and every error always show. */}
      <div className="card" style={{ minHeight: live ? 200 : 120 }}>
        {!live && turns.length === 0 && (
          <p style={{ margin: 0, opacity: 0.7, fontSize: 13.5, lineHeight: 1.7 }}>
            Press <strong>Start call</strong> to speak to ZENITSU. Nothing dials until you do. The call runs in this
            browser: there is no media server, and the microphone is used only while a call is open.
          </p>
        )}
        {visibleTurns.map((turn, index) => (
          <div
            key={`${turn.role}-${index}`}
            style={{
              margin: "0 0 12px",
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
        {live && !showWritten && turns.some((turn) => turn.role === "zenitsu") && (
          <p style={{ margin: "0 0 10px", opacity: 0.55, fontSize: 12.5, fontStyle: "italic" }}>
            Written responses are hidden during calls (your setting). ZENITSU is still speaking.
          </p>
        )}
        {interim && <p style={{ margin: "0 0 12px", opacity: 0.55, fontStyle: "italic" }}>{interim}…</p>}
        {thinking && (
          <p style={{ margin: 0, opacity: 0.7, display: "flex", gap: 8, alignItems: "center" }}>
            <Loader2 size={14} className="spin" /> Zenitsu is reading the records…
          </p>
        )}
        {state === "reconnecting" && (
          <p style={{ margin: 0, opacity: 0.7, display: "flex", gap: 8, alignItems: "center" }}>
            <Loader2 size={14} className="spin" /> Reconnecting to the call…
          </p>
        )}
      </div>

      {/* Typed fallback: speech is optional, never a trap. */}
      <div className="card" style={{ marginTop: 0 }}>
        <label htmlFor="call-console-typed" style={{ fontSize: 12.5, opacity: 0.75 }}>
          Type instead — used when speech is unavailable, or when a figure must be exact
        </label>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <input
            id="call-console-typed"
            className="input"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitTyped();
            }}
            placeholder={live ? "Say something to ZENITSU…" : "Start a call to talk"}
            disabled={!live}
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="button"
            onClick={submitTyped}
            disabled={!live || !typed.trim()}
            style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
          >
            <CornerDownLeft size={15} /> Send
          </button>
        </div>
        <p style={{ margin: "8px 0 0", fontSize: 12.5, opacity: 0.65 }}>
          {speechSupport === "no"
            ? "This browser has no speech recognition, so typing is the way to talk here."
            : "The browser listens while the call is open; ZENITSU's replies are spoken through the same Fish voice as the call screen."}
          {voiceState === "off" && voiceReason ? ` Audio: ${voiceReason}` : ""}
        </p>
      </div>
    </section>
  );
}
