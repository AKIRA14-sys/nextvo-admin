/**
 * The call's audio output.
 *
 * One player, owned by the page, driven by a small state machine so the page never has to
 * guess whether audio is playing. It exists because the call previously had no player at
 * all: it asked the server for speech, then asked again for the same speech, and played
 * neither reliably.
 *
 * Three behaviours here are load-bearing:
 *
 * 1. **Autoplay is unlocked by a real gesture.** Browsers refuse `play()` unless it happens
 *    inside a user gesture. `unlock()` is called from the Start/Answer click and primes the
 *    element with a silent buffer, so later, gesture-less plays are permitted. If a browser
 *    is stricter than that, `play()` rejects and the caller shows an Enable-audio button —
 *    the one path where the owner must act.
 * 2. **A blocked play is reported, never swallowed.** The old code did
 *    `.catch(() => {})`, which is why a call could look fine while making no sound.
 * 3. **Muting is not playing.** A muted element still "plays"; the UI must say muted, not
 *    Speaker ON, which is why `muted` travels with the state.
 */

export type PlaybackState = {
  /** Something is being spoken right now. */
  playing: boolean;
  /** The owner has not muted output. Independent of whether audio can play at all. */
  speakerOn: boolean;
  /** The browser refused a gesture-less play and needs an explicit tap. */
  blocked: boolean;
};

export type PlayOutcome =
  { ok: true } | { ok: false; reason: "blocked" | "unsupported" | "decode" | "aborted"; message: string };

/** A silent 1x1 WAV, used to satisfy the autoplay policy inside a gesture. */
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=";

export function base64ToBytes(base64: string): Uint8Array {
  // atob throws on malformed input; the caller reports it rather than playing a corrupt
  // buffer that fails later with a less useful message.
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Decodes the base64 audio the turn route already generated.
 *
 * The server says what it produced (`contentType`), but a wrong or missing type makes
 * `new Blob` produce something the element cannot play, so a bad value falls back to
 * `audio/mpeg` — what Fish returns in practice — rather than passing through.
 */
export function audioBlob(base64: string, contentType?: string | null): Blob {
  const type = contentType && /^audio\/[a-z0-9.+-]+$/i.test(contentType) ? contentType : "audio/mpeg";
  // Copied into a fresh Uint8Array: the DOM lib wants an ArrayBuffer-backed view, and the
  // one atob produced is typed as ArrayBufferLike.
  return new Blob([new Uint8Array(base64ToBytes(base64))], { type });
}

export type CallPlayer = {
  /** Primes the element inside a user gesture. Must be called from a click or key press. */
  unlock: () => Promise<void>;
  /** Plays one reply. Resolves when playback finishes, is interrupted, or fails. */
  play: (blob: Blob) => Promise<PlayOutcome>;
  /** Stops playback now: the owner interrupted, or the call ended. */
  stop: () => void;
  setMuted: (muted: boolean) => void;
  currentTime: () => number;
  isPlaying: () => boolean;
};

export type CallPlayerOptions = {
  /** Injected for tests; defaults to a real Audio element. */
  audio?: HTMLAudioElement;
  onState?: (state: PlaybackState) => void;
};

export function createCallPlayer(options: CallPlayerOptions = {}): CallPlayer {
  const audio = options.audio ?? new Audio();
  audio.preload = "auto";
  audio.volume = 1;

  let speakerOn = true;
  let blocked = false;
  let playing = false;
  let objectUrl: string | null = null;
  /** Set by stop(); makes an in-flight play resolve as aborted instead of success. */
  let cancelled = false;

  const emit = () => {
    options.onState?.({ playing, speakerOn, blocked });
  };

  function releaseUrl() {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  }

  return {
    async unlock() {
      // Playing a silent, zero-length clip inside the gesture is what makes the *next*
      // play() legal. If even this rejects, the browser is beyond helping here and the
      // caller will surface the Enable-audio button on the first real reply.
      try {
        audio.src = SILENT_WAV;
        audio.muted = !speakerOn;
        await audio.play();
        audio.pause();
      } catch {
        blocked = true;
        emit();
      }
    },

    async play(blob) {
      cancelled = false;
      blocked = false;
      releaseUrl();

      objectUrl = URL.createObjectURL(blob);
      audio.src = objectUrl;
      audio.muted = !speakerOn;
      playing = true;
      emit();

      const finished = new Promise<void>((resolve) => {
        const done = () => {
          audio.onended = null;
          audio.onerror = null;
          resolve();
        };
        audio.onended = done;
        // A decode failure fires error rather than ended; without this the promise never
        // settles and the call sits in "speaking" forever.
        audio.onerror = done;
      });

      try {
        await audio.play();
      } catch {
        playing = false;
        blocked = true;
        releaseUrl();
        emit();
        return {
          ok: false,
          reason: "blocked",
          message: "The browser blocked audio playback. Tap Enable audio to hear Zenitsu.",
        };
      }

      await finished;

      const wasCancelled = cancelled;
      playing = false;
      releaseUrl();
      emit();

      if (wasCancelled) return { ok: false, reason: "aborted", message: "Playback stopped." };
      if (audio.error) {
        return { ok: false, reason: "decode", message: "The audio could not be decoded by this browser." };
      }
      return { ok: true };
    },

    stop() {
      cancelled = true;
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        // A stopped element that throws on reset is still stopped.
      }
      playing = false;
      releaseUrl();
      emit();
    },

    setMuted(muted) {
      speakerOn = !muted;
      audio.muted = muted;
      emit();
    },

    currentTime() {
      return audio.currentTime;
    },

    isPlaying() {
      return playing;
    },
  };
}
