import assert from "node:assert/strict";
import test from "node:test";
import { audioBlob, base64ToBytes, createCallPlayer, type PlaybackState } from "../src/lib/call-audio";

/**
 * The call's audio output, tested against a fake element that behaves like a real one:
 * play() can reject (autoplay policy), it fires ended when it finishes, and error when the
 * bytes cannot be decoded.
 */

type FakeAudio = HTMLAudioElement & {
  /** Resolve playback as if it finished. */
  emitEnded: () => void;
  emitError: () => void;
  failNextPlay: (error?: Error) => void;
  state: { plays: number; pauses: number; src: string; volume: number; muted: boolean };
};

function fakeAudio(): FakeAudio {
  const state = { plays: 0, pauses: 0, src: "", volume: 1, muted: false };
  let nextPlayError: Error | null = null;

  const audio = {
    onended: null as (() => void) | null,
    onerror: null as (() => void) | null,
    error: null as unknown,
    currentTime: 0,
    preload: "",
    get src() {
      return state.src;
    },
    set src(value: string) {
      state.src = value;
    },
    get volume() {
      return state.volume;
    },
    set volume(value: number) {
      state.volume = value;
    },
    get muted() {
      return state.muted;
    },
    set muted(value: boolean) {
      state.muted = value;
    },
    async play() {
      state.plays += 1;
      if (nextPlayError) {
        const error = nextPlayError;
        nextPlayError = null;
        throw error;
      }
    },
    pause() {
      state.pauses += 1;
    },
    emitEnded() {
      audio.onended?.();
    },
    emitError() {
      audio.error = { code: 4, message: "decode failed" };
      audio.onerror?.();
    },
    failNextPlay(error = new Error("NotAllowedError")) {
      nextPlayError = error;
    },
    state,
  };
  return audio as unknown as FakeAudio;
}

/** Minimal object-URL bookkeeping so leaks can be asserted. */
function withObjectUrls() {
  const created: string[] = [];
  const revoked: string[] = [];
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let counter = 0;

  URL.createObjectURL = (() => {
    counter += 1;
    const url = `blob:test/${counter}`;
    created.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as typeof URL.revokeObjectURL;

  return {
    created,
    revoked,
    restore() {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    },
  };
}

const blob = () => new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mpeg" });

// ---------------------------------------------------------------------------------------
// Decoding the audio the turn route already produced
// ---------------------------------------------------------------------------------------

test("base64 from the turn route becomes the same bytes", () => {
  const bytes = base64ToBytes(Buffer.from("nextvo").toString("base64"));
  assert.equal(Buffer.from(bytes).toString(), "nextvo");
});

test("the blob carries the server's content type", () => {
  // Without this the element guesses, and a wrong guess is a silent call with no error.
  assert.equal(audioBlob("AAAA", "audio/wav").type, "audio/wav");
  assert.equal(audioBlob("AAAA", "audio/mpeg").type, "audio/mpeg");
});

test("a missing or nonsense content type falls back to mpeg rather than passing through", () => {
  assert.equal(audioBlob("AAAA", undefined).type, "audio/mpeg");
  assert.equal(audioBlob("AAAA", "").type, "audio/mpeg");
  assert.equal(audioBlob("AAAA", "text/html").type, "audio/mpeg", "never trust a non-audio type");
  assert.equal(audioBlob("AAAA", "audio/../../etc").type, "audio/mpeg");
});

test("malformed base64 throws instead of producing a corrupt buffer", () => {
  assert.throws(() => base64ToBytes("not base64 !!!"));
});

// ---------------------------------------------------------------------------------------
// Playing
// ---------------------------------------------------------------------------------------

test("play() resolves when the audio finishes, and revokes the object URL", async () => {
  const urls = withObjectUrls();
  try {
    const audio = fakeAudio();
    const player = createCallPlayer({ audio });
    const outcome = player.play(blob());

    // Let play() reach the await, then finish playback.
    await new Promise((resolve) => setImmediate(resolve));
    audio.emitEnded();

    assert.deepEqual(await outcome, { ok: true });
    assert.equal(urls.created.length, 1);
    assert.deepEqual(urls.revoked, urls.created, "every URL is released");
  } finally {
    urls.restore();
  }
});

test("volume is full and the element is not muted by default", () => {
  const audio = fakeAudio();
  createCallPlayer({ audio });
  assert.equal(audio.volume, 1);
  assert.equal(audio.muted, false, "the speaker is ON by default");
});

test("a blocked autoplay is reported, not swallowed", async () => {
  // The old code did `.catch(() => {})`, which is why a call could look healthy while
  // making no sound at all.
  const urls = withObjectUrls();
  try {
    const audio = fakeAudio();
    audio.failNextPlay();
    const player = createCallPlayer({ audio });
    const outcome = await player.play(blob());

    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.reason, "blocked");
      assert.match(outcome.message, /Enable audio/);
    }
  } finally {
    urls.restore();
  }
});

test("a decode failure settles playback instead of hanging", async () => {
  // Without an onerror handler the promise never resolves and the call sits in "speaking"
  // until the timeout sweep.
  const urls = withObjectUrls();
  try {
    const audio = fakeAudio();
    const player = createCallPlayer({ audio });
    const outcome = player.play(blob());

    await new Promise((resolve) => setImmediate(resolve));
    audio.emitError();

    const result = await outcome;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "decode");
  } finally {
    urls.restore();
  }
});

test("stop() interrupts playback and reports it as aborted", async () => {
  const urls = withObjectUrls();
  try {
    const audio = fakeAudio();
    const player = createCallPlayer({ audio });
    const outcome = player.play(blob());

    await new Promise((resolve) => setImmediate(resolve));
    player.stop();
    audio.emitEnded();

    const result = await outcome;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "aborted");
    assert.ok(audio.state.pauses >= 1, "the element is actually paused");
  } finally {
    urls.restore();
  }
});

test("each play releases the previous URL, so a call cannot leak blobs", async () => {
  const urls = withObjectUrls();
  try {
    const audio = fakeAudio();
    const player = createCallPlayer({ audio });

    const first = player.play(blob());
    await new Promise((resolve) => setImmediate(resolve));
    audio.emitEnded();
    await first;

    const second = player.play(blob());
    await new Promise((resolve) => setImmediate(resolve));
    audio.emitError();
    await second;

    assert.equal(urls.created.length, 2);
    assert.deepEqual(urls.revoked, urls.created);
  } finally {
    urls.restore();
  }
});

// ---------------------------------------------------------------------------------------
// Speaker state — the UI must never claim ON when it is not
// ---------------------------------------------------------------------------------------

test("state reports playing, speakerOn and blocked as they change", async () => {
  const urls = withObjectUrls();
  try {
    const states: PlaybackState[] = [];
    const audio = fakeAudio();
    const player = createCallPlayer({ audio, onState: (state) => states.push({ ...state }) });

    assert.equal(states.length, 0, "nothing is emitted before anything happens");

    const outcome = player.play(blob());
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(states.at(-1)?.playing, true);
    assert.equal(states.at(-1)?.speakerOn, true);

    audio.emitEnded();
    await outcome;
    assert.equal(states.at(-1)?.playing, false);
  } finally {
    urls.restore();
  }
});

test("muting keeps playing but marks the speaker off", () => {
  const audio = fakeAudio();
  const states: PlaybackState[] = [];
  const player = createCallPlayer({ audio, onState: (state) => states.push({ ...state }) });

  player.setMuted(true);
  assert.equal(states.at(-1)?.speakerOn, false, "the UI must not say Speaker ON while muted");
  assert.equal(audio.muted, true);

  player.setMuted(false);
  assert.equal(states.at(-1)?.speakerOn, true);
  assert.equal(audio.muted, false);
});

test("unlock() plays inside the gesture so later plays are allowed", async () => {
  const audio = fakeAudio();
  const player = createCallPlayer({ audio });
  await player.unlock();
  assert.ok(audio.state.plays >= 1, "a silent clip is played during the Start call gesture");
});

test("unlock() survives a browser that refuses even that", async () => {
  const audio = fakeAudio();
  audio.failNextPlay();
  const states: PlaybackState[] = [];
  const player = createCallPlayer({ audio, onState: (state) => states.push({ ...state }) });

  await player.unlock();
  assert.equal(states.at(-1)?.blocked, true, "and the owner is told, rather than left guessing");
  assert.equal(states.at(-1)?.speakerOn, true, "a blocked browser is not a muted speaker");
});
