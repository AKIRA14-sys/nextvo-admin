/**
 * The call's microphone: one recogniser, restarted for as long as the call is live.
 *
 * Browser speech recognition is not a stream. It ends after a pause, after a stretch of
 * silence, or when the tab loses focus, and the only way to keep listening is to start the
 * next session. The call page used to construct the recogniser and then never start it, so
 * the microphone never listened at all; when it did start one, `continuous = false` meant it
 * stopped after the first sentence and `onend` only cleared a spinner.
 *
 * This module owns the restart. The rules it enforces, because getting them wrong is how a
 * call talks to itself:
 *
 * - **It stops while Zenitsu speaks.** Otherwise the microphone hears the speaker, sends it
 *   back as the owner's speech, and the call answers itself forever. The page gates this
 *   through `pause()`/`resume()` around playback.
 * - **It never restarts after the call ended.** `stop()` clears the restart flag first, so a
 *   late `onend` cannot resurrect a session on a dead call.
 * - **A deliberate stop is not an error.** `abort()` fires `aborted`; treating that as a
 *   failure would put "speech recognition stopped: aborted" on screen every single turn.
 * - **One submission per utterance.** Results arrive repeatedly as they are refined. Only
 *   finalised text is submitted, and a short guard window discards the echo of the same
 *   sentence that some engines deliver twice.
 * - **The microphone is requested once.** Only the recogniser's own capture is used; the
 *   permission check earlier in the call releases its tracks immediately.
 */

export type Recognizer = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: RecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};

type RecognitionEventLike = {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } } & ArrayLike<{ transcript: string }>>;
};

export type SpeechRecognitionCtor = new () => Recognizer;

/** Finds the recogniser on a window-like object, or null where there is none. */
export function detectSpeechRecognition(target: unknown): SpeechRecognitionCtor | null {
  const candidate = target as Record<string, unknown> | null;
  const ctor = candidate?.SpeechRecognition ?? candidate?.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as SpeechRecognitionCtor) : null;
}

export type RecognitionControllerOptions = {
  recognizer: Recognizer;
  /** Called with finalised text only. */
  onFinal: (text: string) => void;
  /** Interim words, for display. Never submitted. */
  onInterim?: (text: string) => void;
  onListeningChange?: (listening: boolean) => void;
  onError?: (error: { code: string; message: string; fatal: boolean }) => void;
  /** Minimum gap between accepts, to swallow duplicate results from the same utterance. */
  duplicateWindowMs?: number;
  now?: () => number;
};

export type RecognitionController = {
  /** Begins listening, and keeps listening until paused, stopped, or a fatal error. */
  start: () => void;
  /** Stops while Zenitsu speaks; `resume()` picks up again. */
  pause: () => void;
  /** Starts again after playback, if the owner still wants to be heard. */
  resume: () => void;
  /** The owner muted the microphone. */
  mute: () => void;
  /** The owner wants to be heard again. Clears the mute and starts listening. */
  unmute: () => void;
  /** Ends listening for the rest of the call. Late events cannot restart it. */
  stop: () => void;
  isListening: () => boolean;
  isMuted: () => boolean;
};

const FATAL_ERRORS = new Set(["not-allowed", "service-not-allowed", "audio-capture"]);

export function createRecognitionController(options: RecognitionControllerOptions): RecognitionController {
  const { recognizer } = options;
  const duplicateWindowMs = options.duplicateWindowMs ?? 900;
  const now = options.now ?? (() => Date.now());

  let wanted = false; // the owner wants to be heard
  let muted = false; // the owner has switched the microphone off
  let running = false; // a recognition session is actually open
  let stopped = false; // the call has ended; nothing may restart
  let fatal = false; // a permission/device failure; retrying would just repeat it
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  // null, not 0: a zero sentinel makes the *first* utterance look like a duplicate when
  // the clock is near zero, which is exactly what a test clock is.
  let lastAcceptedAt: number | null = null;
  let backoffMs = 250;

  const setListening = (value: boolean) => {
    if (running !== value) options.onListeningChange?.(value);
    running = value;
  };

  function clearRestart() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function attempt() {
    if (stopped || fatal || !wanted || muted) return;
    if (running) return;
    try {
      recognizer.start();
      running = true;
      backoffMs = 250;
      options.onListeningChange?.(true);
    } catch {
      // "already started" lands here and is harmless; schedule a retry that a real start
      // will cancel. Backoff grows so a permanently broken recogniser cannot spin.
      running = false;
      options.onListeningChange?.(false);
      clearRestart();
      restartTimer = setTimeout(attempt, backoffMs);
      backoffMs = Math.min(backoffMs * 2, 4000);
    }
  }

  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.lang = "en-NG";

  recognizer.onresult = (event) => {
    let finalText = "";
    let interimText = "";
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      if (result.isFinal) finalText += result[0].transcript;
      else interimText += result[0].transcript;
    }

    if (interimText.trim()) options.onInterim?.(interimText);
    if (!finalText.trim()) return;

    options.onInterim?.("");

    // Some engines deliver the same final twice when a session ends mid-utterance.
    const stamp = now();
    if (lastAcceptedAt !== null && stamp - lastAcceptedAt < duplicateWindowMs) return;
    lastAcceptedAt = stamp;

    options.onFinal(finalText.trim());
  };

  recognizer.onerror = (event) => {
    const code = String(event?.error ?? "unknown");
    if (code === "aborted" || code === "no-speech") {
      // Not failures: abort() is how this module pauses, and silence is not an error.
      // onend handles the restart, so nothing is reported here.
      return;
    }
    if (FATAL_ERRORS.has(code)) {
      fatal = true;
      wanted = false;
      setListening(false);
      options.onError?.({
        code,
        message:
          code === "not-allowed" || code === "service-not-allowed"
            ? "Speech recognition is blocked for this site. Allow it in the browser's settings, or type instead."
            : "No microphone could be captured. Check the device and try again, or type instead.",
        fatal: true,
      });
      return;
    }
    options.onError?.({
      code,
      message: `Speech recognition stopped: ${code}. You can type instead.`,
      fatal: false,
    });
  };

  recognizer.onend = () => {
    setListening(false);
    // The critical line: restart only if the call is alive and the owner wants to be heard.
    // A session that ends because Zenitsu started speaking must NOT come back mid-speech.
    if (stopped || fatal || !wanted || muted) return;
    clearRestart();
    restartTimer = setTimeout(attempt, backoffMs);
  };

  return {
    start() {
      if (stopped) return;
      wanted = true;
      muted = false;
      attempt();
    },
    pause() {
      // Deliberately keeps `wanted` true: the owner still wants to be heard, we are only
      // waiting for Zenitsu to finish. onend will not restart while paused because `wanted`
      // is checked together with the pause flag below.
      wanted = false;
      clearRestart();
      if (running) {
        try {
          recognizer.abort();
        } catch {
          // Already stopped.
        }
        // We initiated the teardown, so stop claiming a session is open. onend will fire
        // shortly and find `wanted` false, which is what keeps it from restarting.
        running = false;
      }
      setListening(false);
    },
    resume() {
      if (stopped || muted) return;
      wanted = true;
      attempt();
    },
    mute() {
      muted = true;
      wanted = false;
      clearRestart();
      if (running) {
        try {
          recognizer.abort();
        } catch {
          // Already stopped.
        }
        running = false;
      }
      setListening(false);
    },
    unmute() {
      if (stopped) return;
      muted = false;
      wanted = true;
      attempt();
    },
    stop() {
      stopped = true;
      wanted = false;
      clearRestart();
      if (running) {
        try {
          recognizer.abort();
        } catch {
          // Already stopped.
        }
        running = false;
      }
      setListening(false);
    },
    isListening: () => running,
    isMuted: () => muted,
  };
}
