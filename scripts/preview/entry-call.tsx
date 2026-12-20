import { createRoot } from "react-dom/client";
import CallPage from "@/app/(admin)/zenitsu/call/page";

/**
 * Mounts the real call screen with a mocked network, so a whole turn can be driven.
 *
 * The component, its state machine, its audio player and its recognition controller are
 * the ones that ship. Only two things are substituted:
 *
 *   - `fetch`, because there is no server here;
 *   - the audio element's `play`, because jsdom has no audio pipeline.
 *
 * Both substitutions are recorded, which is the point: the test then asserts that a spoken
 * sentence produced exactly one turn request, that the reply's own audio was played, and
 * that the microphone was paused while it played.
 *
 * The recogniser is a real object with the browser's contract, driven by the test through
 * `window.__speech`. That means the controller under test is exercised as it would be in a
 * browser, rather than being mocked away.
 */

type Recorder = {
  requests: { url: string; method: string; body: unknown }[];
  plays: { src: string; at: number }[];
  pauses: number;
  /** Whether a recognition session is open at the moment of each audio play. */
  playing: { at: number }[];
};

const recorder: Recorder = { requests: [], plays: [], pauses: 0, playing: [] };
(window as unknown as { __recorder: Recorder }).__recorder = recorder;

/** A SpeechRecognition stand-in with the browser's contract. */
class FakeRecognition {
  continuous = false;
  interimResults = false;
  lang = "";
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  onstart: (() => void) | null = null;

  static instances: FakeRecognition[] = [];
  started = false;

  constructor() {
    FakeRecognition.instances.push(this);
  }

  start() {
    if (this.started) throw new Error("already started");
    this.started = true;
    this.onstart?.();
  }

  stop() {
    this.started = false;
    this.onend?.();
  }

  abort() {
    this.started = false;
    this.onend?.();
  }

  /** Delivers a finalised utterance, shaped exactly as the browser does. */
  say(text: string) {
    const alternative = [{ transcript: text, confidence: 1 }];
    this.onresult?.({
      resultIndex: 0,
      results: [Object.assign(alternative, { isFinal: true })],
    });
  }
}

(window as unknown as { webkitSpeechRecognition: unknown }).webkitSpeechRecognition = FakeRecognition;
(window as unknown as { __speech: unknown }).__speech = FakeRecognition;

/** Audio: record the play, then fire `ended` so the cycle continues. */
const playSpy = function play(this: HTMLAudioElement) {
  recorder.plays.push({ src: this.src.slice(0, 40), at: Date.now() });
  const controllerInstance = FakeRecognition.instances.at(-1);
  recorder.playing.push({ at: Date.now() });
  // A real element plays while the microphone is stopped. Record whether it was.
  recorder.requests.push({
    url: `__recognition_open_during_play=${controllerInstance?.started ?? false}`,
    method: "INTERNAL",
    body: null,
  });
  setTimeout(() => this.onended?.(new Event("ended")), 0);
  return Promise.resolve();
};

Object.defineProperty(HTMLMediaElement.prototype, "play", {
  configurable: true,
  writable: true,
  value: playSpy,
});
Object.defineProperty(HTMLMediaElement.prototype, "pause", {
  configurable: true,
  writable: true,
  value: function pause(this: HTMLAudioElement) {
    recorder.pauses += 1;
  },
});
Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
  configurable: true,
  writable: true,
  value: 0,
});

const FAKE_AUDIO = btoa("fake-mp3-bytes");

/**
 * jsdom defines no `Response`, and Node's refuses the relative request URLs the page uses
 * (correct in a browser). So a minimal Response is provided: enough of the contract for the
 * page — `ok`, `status`, `json()`, `blob()` — and nothing else.
 */
class HarnessResponse {
  readonly status: number;
  readonly ok: boolean;
  /** Real Response always has headers; the call page reads content-type to find the stream. */
  readonly headers: { get: (name: string) => string | null };
  private readonly payload: string | Uint8Array;
  private readonly type: string;

  constructor(payload: string | Uint8Array, init: { status?: number; headers?: Record<string, string> } = {}) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.payload = payload;
    this.type = init.headers?.["content-type"] ?? "application/json";
    this.headers = {
      get: (name: string) => (name.toLowerCase() === "content-type" ? this.type : null),
    };
  }

  async json() {
    return JSON.parse(typeof this.payload === "string" ? this.payload : "{}");
  }

  async blob() {
    const bytes = typeof this.payload === "string" ? new TextEncoder().encode(this.payload) : this.payload;
    // Copied so the view is ArrayBuffer-backed, which is what BlobPart requires.
    return new Blob([new Uint8Array(bytes)], { type: this.type });
  }
}

const ResponseCtor = HarnessResponse as unknown as typeof Response;

/**
 * `window.fetch` is not enough.
 *
 * A bare `fetch(...)` in a bundle resolves against the global scope, which in Node is
 * `globalThis` — a different object from jsdom's `window`. Setting only `window.fetch` left
 * every request going to Node's real implementation, which then rejected the relative URL.
 * Both are replaced, because the page calls `fetch` unqualified.
 */
const harnessFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input.toString();
  const method = init?.method ?? "GET";
  let body: unknown = null;
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  recorder.requests.push({ url, method, body });

  // Start an outgoing call.
  if (url.endsWith("/api/zenitsu/call") && method === "POST") {
    return new ResponseCtor(JSON.stringify({ session: { id: "11111111-1111-4111-8111-111111111111" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  // End a call.
  if (url.endsWith("/api/zenitsu/call") && method === "PATCH") {
    return new ResponseCtor(JSON.stringify({ ok: true }), { status: 200 });
  }

  // One conversation turn: a reply that already carries its own audio.
  if (url.includes("/api/zenitsu/call/turn")) {
    return new ResponseCtor(
      JSON.stringify({
        reply: "Yes sir, I can hear you clearly.",
        provider: "test",
        dataAvailable: true,
        unavailable: [],
        voice: { generated: true, audioBase64: FAKE_AUDIO, contentType: "audio/mpeg" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // The speak route, used only for a reply that arrived without audio.
  if (url.includes("/api/zenitsu/speak")) {
    return new ResponseCtor(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "audio/mpeg" },
    });
  }

  return new ResponseCtor(JSON.stringify({ error: `unmocked ${url}` }), { status: 404 });
}) as typeof window.fetch;

window.fetch = harnessFetch;
globalThis.fetch = harnessFetch;

/**
 * The microphone.
 *
 * jsdom reports `isSecureContext === false` for a plain-http URL, and the real microphone
 * helper correctly refuses in that case — which is honest behaviour that has nothing to do
 * with the call cycle. So the harness supplies the two things a secure page with a granted
 * microphone has: a secure context, and a getUserMedia that returns one track.
 *
 * The track is real enough to be stopped, which is what lets the test assert the call does
 * not hold the device open.
 */
Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: true });

const stoppedTracks: string[] = [];
(window as unknown as { __stoppedTracks: string[] }).__stoppedTracks = stoppedTracks;

Object.defineProperty(window.navigator, "mediaDevices", {
  configurable: true,
  value: {
    getUserMedia: async () => ({
      getAudioTracks: () => [{ label: "Test Microphone", stop: () => stoppedTracks.push("stopped") }],
      getTracks: () => [{ stop: () => stoppedTracks.push("stopped") }],
    }),
  },
});

Object.defineProperty(window.navigator, "permissions", {
  configurable: true,
  value: {
    query: async () => ({ state: "granted" }),
  },
});

const mount = document.getElementById("root");
if (mount) {
  createRoot(mount).render(<CallPage />);
}
