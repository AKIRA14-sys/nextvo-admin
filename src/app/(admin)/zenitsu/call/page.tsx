"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AlertTriangle, ArrowLeft, History, Loader2, Mic, MicOff, PhoneCall, PhoneOff, Volume2 } from "lucide-react";
import { CALL_DISCLOSURES, CALL_TRANSPORT_NOTE, MAX_CALL_SECONDS } from "@/lib/server/zenitsu/call";
import {
  micAdvice,
  readPermissionState,
  requestMicrophone,
  type MicFailure,
  type MicPermission,
} from "@/lib/microphone";

/**
 * The call screen.
 *
 * This is a voice conversation, done honestly with what the project actually has:
 *
 * - **Listening** uses the browser's SpeechRecognition. If the browser has none — Firefox
 *   today, among others — the screen says so and offers typing instead of pretending the
 *   microphone failed. A microphone that silently does nothing is worse than an explicit
 *   "not available here".
 * - **Speaking** uses the server's Fish adapter, the same one behind the chat Listen
 *   button. If no voice is configured the transcript still advances and the screen says
 *   audio is off; the call keeps working as a text call.
 * - **The audio never leaves the page.** There is no media server in this project; what
 *   travels to the server is the transcript text, which is exactly what the route labels
 *   as browser-origin.
 *
 * The thing this screen must never do is look alive when it is not. Every failure below
 * has a visible state: no microphone, no recognition, no voice, session ended, provider
 * down.
 */

type Recognition = {
  start: () => void;
  stop: () => void;
  abort: () => void;
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
};

type RecognitionEvent = {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: { isFinal: boolean; 0: { transcript: string } };
  };
};

type CallTurn = { role: "owner" | "zenitsu"; text: string; at: number };

type CallState = "idle" | "starting" | "live" | "ending" | "ended";

export default function CallPage() {
  const [state, setState] = useState<CallState>("idle");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<CallTurn[]>([]);
  const [interim, setInterim] = useState("");
  const [listening, setListening] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<"unknown" | "on" | "off">("unknown");
  const [speechSupport, setSpeechSupport] = useState<"unknown" | "yes" | "no">("unknown");
  const [micPermission, setMicPermission] = useState<MicPermission>("unknown");
  const [micFailure, setMicFailure] = useState<MicFailure | null>(null);
  const [micLabel, setMicLabel] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [elapsed, setElapsed] = useState(0);

  const recognitionRef = useRef<Recognition | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const searchParams = useSearchParams();
  const acceptId = searchParams.get("accept");

  const startedAtRef = useRef<number>(0);
  const sessionRef = useRef<string | null>(null);
  const endedRef = useRef(false);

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

  // A call left open would keep billing turns; the clock is visible for that reason.
  useEffect(() => {
    if (state !== "live") return;
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [state]);

  const endCall = useCallback(async (reason: "owner" | "timeout" | "error" | "network" = "owner") => {
    if (endedRef.current) return;
    endedRef.current = true;
    recognitionRef.current?.abort();
    setListening(false);
    const id = sessionRef.current;
    if (!id) {
      setState("ended");
      return;
    }
    setState("ending");
    try {
      await fetch("/api/zenitsu/call", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: id, reason }),
      });
    } catch {
      // The session will be swept by the timeout path; losing the end call is not worth
      // blocking the UI on.
    }
    setState("ended");
  }, []);

  // The cap is enforced server-side as well; this is the polite half.
  useEffect(() => {
    if (state !== "live") return;
    if (elapsed >= MAX_CALL_SECONDS) void endCall("timeout");
  }, [elapsed, state, endCall]);

  const speakReply = useCallback(async (text: string) => {
    try {
      const response = await fetch("/api/zenitsu/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        setVoiceState("off");
        setError(payload.error ? `Audio unavailable: ${payload.error}` : "Audio is unavailable.");
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      setVoiceState("on");
      if (audioRef.current) {
        audioRef.current.src = url;
        await audioRef.current.play().catch(() => {
          // Autoplay may be blocked; the transcript is still there.
        });
      }
    } catch {
      setVoiceState("off");
    }
  }, []);

  const say = useCallback(
    async (text: string) => {
      const id = sessionRef.current;
      if (!id || !text.trim() || thinking) return;
      const at = startedAtRef.current ? Number(((Date.now() - startedAtRef.current) / 1000).toFixed(2)) : undefined;
      setTurns((prev) => [...prev, { role: "owner", text: text.trim(), at: at ?? 0 }]);
      setThinking(true);
      setError(null);
      try {
        const response = await fetch("/api/zenitsu/call/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id, text: text.trim(), atSeconds: at }),
        });
        const payload = (await response.json().catch(() => ({}))) as {
          reply?: string;
          error?: string;
          voice?: { generated: boolean; reason?: string };
          unavailable?: string[];
          ended?: boolean;
        };
        if (!response.ok) {
          if (payload.ended) {
            setError(payload.error ?? "The call ended.");
            await endCall("timeout");
            return;
          }
          throw new Error(payload.error ?? "Zenitsu could not answer.");
        }
        const reply = payload.reply ?? "";
        setTurns((prev) => [...prev, { role: "zenitsu", text: reply, at: at ?? 0 }]);
        if (payload.voice?.generated) await speakReply(reply);
        else setVoiceState("off");
        if (payload.unavailable?.length) {
          setError(`Some data was unavailable: ${payload.unavailable.join(", ")}.`);
        }
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Zenitsu could not answer.");
      } finally {
        setThinking(false);
      }
    },
    [thinking, endCall, speakReply],
  );

  const startListening = useCallback(() => {
    if (!recognitionRef.current) return;
    setInterim("");
    try {
      recognitionRef.current.start();
      setListening(true);
    } catch {
      // start() throws if already started; harmless.
    }
  }, []);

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
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
   * Wires speech recognition to the current session.
   *
   * Extracted because an incoming call and an outgoing one both need it, and two copies
   * of a recognition handler is how one of them quietly stops working.
   */
  const startRecognition = useCallback(() => {
    // Speech recognition is wired after the session exists, so a transcript cannot
    // arrive before there is somewhere to put it.
    const candidate = window as unknown as Record<string, unknown>;
    const Ctor = (candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition) as
      (new () => Recognition) | undefined;
    if (Ctor) {
      const recognition = new Ctor();
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.lang = "en-NG";
      recognition.onresult = (event) => {
        let finalText = "";
        let partial = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          if (result.isFinal) finalText += result[0].transcript;
          else partial += result[0].transcript;
        }
        setInterim(partial);
        if (finalText.trim()) {
          setInterim("");
          void say(finalText);
        }
      };
      recognition.onerror = (event) => {
        setListening(false);
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          // Recognition can be blocked even when getUserMedia succeeded: Chrome treats
          // speech recognition as a separate permission from microphone capture.
          setMicPermission("denied");
          setMicFailure({
            kind: "denied",
            recoverable: false,
            message:
              "Speech recognition is blocked for this site. Allow it in your browser's settings, or type instead.",
          });
        } else if (event.error === "no-speech") {
          setError("Nothing was heard. Tap the microphone and try again.");
        } else if (event.error && event.error !== "aborted") {
          setError(`Speech recognition stopped: ${event.error}. You can type instead.`);
        }
      };
      recognition.onend = () => setListening(false);
      recognitionRef.current = recognition;
    }
  }, [say]);

  /**
   * Joins a call that Zenitsu initiated.
   *
   * The session already exists and is already ringing, so this must NOT create another one
   * — it answers the existing call and adopts it. The opening message is written by the
   * database as the first transcript turn, which is why the transcript is loaded rather
   * than emptied.
   */
  const acceptIncoming = useCallback(
    async (callId: string) => {
      setError(null);
      setMicFailure(null);
      setState("starting");
      try {
        // Microphone first: an answered call with a dead microphone is worse than a
        // declined one, and the owner is not left on a silent line.
        const mic = await ensureMicrophone();
        if (!mic) return;

        const response = await fetch("/api/zenitsu/call/ring", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callId, action: "answer" }),
        });
        const payload = (await response.json().catch(() => ({}))) as {
          call?: { id: string; openingMessage?: string | null };
          error?: string;
        };
        if (!response.ok || !payload.call) {
          throw new Error(payload.error ?? "That call is no longer ringing.");
        }

        sessionRef.current = payload.call.id;
        setSessionId(payload.call.id);
        startedAtRef.current = Date.now();
        endedRef.current = false;
        setElapsed(0);

        // The server wrote the opening line as turn 1; show it before listening.
        setTurns(payload.call.openingMessage ? [{ role: "zenitsu", text: payload.call.openingMessage, at: 0 }] : []);
        setState("live");

        // Speak the reason for the call, using the same voice path as any reply.
        if (payload.call.openingMessage) await speakReply(payload.call.openingMessage);

        startRecognition();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "The call could not be answered.");
        setState("idle");
      }
    },
    [ensureMicrophone, speakReply, startRecognition],
  );

  // An incoming call arrives here as ?accept=<id>. The overlay already answered it, so
  // this only adopts the session; guarding on the id being plausible keeps a malformed URL
  // from reaching the API at all.
  const acceptedRef = useRef(false);
  useEffect(() => {
    if (!acceptId || acceptedRef.current) return;
    if (!/^[0-9a-f-]{36}$/i.test(acceptId)) return;
    acceptedRef.current = true;
    void acceptIncoming(acceptId);
  }, [acceptId, acceptIncoming]);

  const startCall = useCallback(async () => {
    setError(null);
    setMicFailure(null);
    setState("starting");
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
      setState("live");

      startRecognition();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start the call.");
      setState("idle");
    }
  }, [ensureMicrophone, startRecognition]);

  // Leaving the page must not leave a session open.
  useEffect(() => {
    return () => {
      recognitionRef.current?.abort();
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
              <button
                className={listening ? "button danger" : "button primary"}
                onClick={() => {
                  if (listening) {
                    recognitionRef.current?.stop();
                    setListening(false);
                  } else {
                    startListening();
                  }
                }}
                disabled={speechSupport !== "yes" || thinking}
                aria-pressed={listening}
                title={speechSupport === "no" ? "This browser has no speech recognition" : undefined}
              >
                {listening ? <MicOff size={16} /> : <Mic size={16} />}
                {listening ? "Stop listening" : "Speak"}
              </button>
              <button className="button danger" onClick={() => void endCall("owner")}>
                <PhoneOff size={16} /> End call
              </button>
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
          {voiceState === "off" && (
            <p style={{ margin: 0 }}>
              Audio replies are off (no voice configured or the provider declined), so answers appear as text.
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

        {turns.map((turn, index) => (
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
