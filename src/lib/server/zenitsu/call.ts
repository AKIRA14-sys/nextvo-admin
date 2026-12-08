/**
 * Call limits and the honest description of what this calling feature is.
 *
 * Kept apart from the route so the numbers are testable, and so the one sentence that
 * must not drift — what the audio actually is — sits next to the limits that shape it.
 */

/** Hard ceiling on a call. A tab left open must not bill turns indefinitely. */
export const MAX_CALL_SECONDS = 15 * 60;

/**
 * One spoken turn, in characters.
 *
 * Shorter than the chat limit because this is heard, not read: a 1,500-character answer
 * is nearly two minutes of speech, and nobody on a call wants that. STT output is also
 * bounded here so a runaway recogniser cannot post a transcript the size of a document.
 */
export const MAX_TURN_CHARS = 1000;

/** How the page should describe the audio path, in one place. */
export const CALL_TRANSPORT_NOTE =
  "Audio is captured and played in your browser. Speech is transcribed by the browser's own recogniser, not by a server, so the transcript is not independently verified.";

/**
 * Which Fish voice a call should use, if any. Never defaulted to a guess.
 *
 * Typed as a plain string map rather than NodeJS.ProcessEnv so a caller can pass a small
 * literal in a test without also having to invent `NODE_ENV`.
 */
export function voiceForCall(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.FISH_VOICE_ID_ZENITSU?.trim() || undefined;
}

/**
 * True when this environment can do browser speech recognition at all.
 *
 * Server-side this is unknowable — it depends on the browser — so the page asks at
 * runtime and this returns the capability it should prefer. Kept as a named function so
 * the UI does not inline a feature test that would differ from the one the tests check.
 */
export function speechRecognitionFeature(): "SpeechRecognition" | "webkitSpeechRecognition" | null {
  if (typeof window === "undefined") return null;
  const candidate = window as unknown as Record<string, unknown>;
  if (typeof candidate.SpeechRecognition === "function") return "SpeechRecognition";
  if (typeof candidate.webkitSpeechRecognition === "function") return "webkitSpeechRecognition";
  return null;
}

/**
 * What the call UI must tell the owner before they speak.
 *
 * Three separate truths, each of which the UI is required to surface rather than imply:
 * audio stays local, the transcript is browser-produced, and the answer is still the same
 * Zenitsu with the same limits.
 */
export const CALL_DISCLOSURES = [
  "Your microphone is used only while the call is live; nothing is recorded to disk.",
  "Speech is transcribed in your browser. The server stores the text, not the audio.",
  "Zenitsu still cannot spend money or perform an approved action mid-call.",
] as const;
