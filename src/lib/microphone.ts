/**
 * Microphone permission, as a state machine rather than a try/catch.
 *
 * The naive version — call getUserMedia, catch the error, show "microphone unavailable" —
 * collapses six different situations into one message, and three of those are fixable by
 * the person looking at the screen:
 *
 *   prompt     never asked yet. The right move is to ask.
 *   granted    usable.
 *   denied     refused. Only the browser's site settings can change this; a retry button
 *              is a lie, because the browser will not prompt again.
 *   no-device  no microphone is attached. Nothing the user does to permissions helps.
 *   busy       another application holds the device. Closing that application helps.
 *   insecure   the page is not on HTTPS (or localhost), where the API does not exist at
 *              all. Development-only, but confusing when it happens.
 *
 * Telling someone "microphone unavailable" when the real answer is "you blocked it in
 * Chrome six months ago" wastes their time. This file names the situation so the UI can
 * say what to do about it.
 *
 * Everything here is pure and environment-injected, so it can be tested without a browser.
 */

export type MicPermission = "unknown" | "prompt" | "granted" | "denied";

export type MicFailure =
  | { kind: "denied"; recoverable: false; message: string }
  | { kind: "no-device"; recoverable: false; message: string }
  | { kind: "busy"; recoverable: true; message: string }
  | { kind: "insecure"; recoverable: false; message: string }
  | { kind: "unsupported"; recoverable: false; message: string }
  | { kind: "unknown"; recoverable: true; message: string };

export type MicState =
  | { ok: true; permission: "granted"; label: string | null }
  | { ok: false; permission: MicPermission; failure: MicFailure };

/**
 * The parts of the browser this module needs, named so tests can supply them.
 *
 * Deliberately structural rather than `MediaDevices`: a narrower interface means a test
 * cannot accidentally pass a mock that would not work in a real browser.
 */
export type MicEnvironment = {
  /** False when `navigator.mediaDevices.getUserMedia` is missing — usually HTTP. */
  hasGetUserMedia: boolean;
  isSecureContext: boolean;
  /** Resolves with the device label, or rejects with the browser's error. */
  request: () => Promise<{ label: string | null }>;
  /** The Permissions API, when the browser has it. */
  queryPermission?: () => Promise<string>;
};

/** Maps a getUserMedia rejection to a failure the UI can act on. */
export function classifyMicError(error: unknown): MicFailure {
  const name =
    typeof error === "object" && error !== null && "name" in error ? String((error as { name?: unknown }).name) : "";

  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return {
        kind: "denied",
        recoverable: false,
        // A retry button here would do nothing: the browser does not prompt twice.
        message:
          "Microphone access is blocked for this site. Allow it in your browser's site settings, then reload the page.",
      };
    case "NotFoundError":
    case "OverconstrainedError":
      return {
        kind: "no-device",
        recoverable: false,
        message: "No microphone was found. Connect one and reload the page.",
      };
    case "NotReadableError":
    case "AbortError":
      return {
        kind: "busy",
        recoverable: true,
        message: "The microphone is in use by another application. Close it and try again.",
      };
    default:
      return {
        kind: "unknown",
        recoverable: true,
        message: "The microphone could not be started. Try again, or type your question instead.",
      };
  }
}

/**
 * Asks for the microphone and reports what actually happened.
 *
 * The stream is stopped immediately after a successful request. This is not an oversight:
 * the call page does not record audio, and speech recognition opens its own capture. Holding
 * the device open would light the browser's recording indicator for the whole call while
 * nothing was being recorded — which would be a misleading thing to show someone.
 */
export async function requestMicrophone(env: MicEnvironment): Promise<MicState> {
  if (!env.hasGetUserMedia) {
    return {
      ok: false,
      permission: "unknown",
      failure: env.isSecureContext
        ? {
            kind: "unsupported",
            recoverable: false,
            message: "This browser cannot capture audio. You can type your side of the call instead.",
          }
        : {
            kind: "insecure",
            recoverable: false,
            message: "Microphone access needs a secure (https) page. You can type instead.",
          },
    };
  }

  try {
    const { label } = await env.request();
    return { ok: true, permission: "granted", label: label ?? null };
  } catch (error) {
    const failure = classifyMicError(error);
    return { ok: false, permission: failure.kind === "denied" ? "denied" : "prompt", failure };
  }
}

/** Reads the browser's own view of the permission, where the Permissions API exists. */
export async function readPermissionState(env: Pick<MicEnvironment, "queryPermission">): Promise<MicPermission> {
  if (!env.queryPermission) return "unknown";
  try {
    const value = await env.queryPermission();
    if (value === "granted" || value === "denied" || value === "prompt") return value;
    return "unknown";
  } catch {
    // Firefox historically rejected 'microphone' here; an unreadable state is not an error.
    return "unknown";
  }
}

/**
 * What to tell the owner before they tap Speak.
 *
 * A browser that has already denied the permission will not prompt again, so the honest
 * thing is to say so up front rather than let them tap a button that cannot work.
 */
export function micAdvice(state: MicPermission): { level: "none" | "info" | "warning"; text: string } {
  switch (state) {
    case "denied":
      return {
        level: "warning",
        text: "Microphone access is blocked. Allow it in your browser's site settings to speak; typing works now.",
      };
    case "prompt":
      return { level: "info", text: "Your browser will ask for microphone access when you tap Speak." };
    case "granted":
      return { level: "none", text: "" };
    default:
      return { level: "none", text: "" };
  }
}

/**
 * Whether a device can be offered for a call.
 *
 * A device with an empty label is not usable information — labels are blank until
 * permission is granted — so it is described generically rather than shown as "".
 */
export function describeDevice(label: string | null): string {
  const trimmed = (label ?? "").trim();
  return trimmed || "Default microphone";
}
