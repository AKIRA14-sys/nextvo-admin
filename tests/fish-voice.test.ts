import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FISH_MODEL,
  describeKeyShape,
  FREE_FISH_MODELS,
  isFreeFishModel,
  MAX_TTS_CHARS,
  readFishConfig,
  speak,
} from "../src/lib/server/voice/fish";

/**
 * The expensive failure this file exists to prevent: Fish Audio silently substitutes a
 * paid model when the `model` header is missing or unrecognised, and "unrecognised"
 * includes a typo. Getting that wrong bills the owner without anyone choosing to.
 *
 * The second is an invented voice id, which would speak the owner's briefings in an
 * arbitrary stranger's voice.
 */

const TEXT = "Good evening, sir. Verified revenue today was ₦120,000.";

function config(overrides: Partial<Parameters<typeof speak>[0]["config"] & object> = {}) {
  return {
    apiKey: "fish-key",
    referenceId: "voice-chosen-by-the-owner",
    model: DEFAULT_FISH_MODEL,
    ...overrides,
  } as Parameters<typeof speak>[0]["config"];
}

function fakeFetch(response: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return response();
    }) as unknown as typeof fetch,
  };
}

// ---------------------------------------------------------------------------------------
// Model selection: the paid-fallback trap
// ---------------------------------------------------------------------------------------

test("only the free model ids are accepted", () => {
  for (const model of FREE_FISH_MODELS) assert.equal(isFreeFishModel(model), true, model);
  // Paid ids must never pass, even though they are otherwise valid model names.
  for (const paid of ["s2.1-pro", "s3-pro", "s1", "s2-pro", "drama-3"]) {
    assert.equal(isFreeFishModel(paid), false, paid);
  }
});

test("a typo'd or unknown model falls back to the free default, never to paid", () => {
  const settings = readFishConfig({
    FISH_API_KEY: "k",
    FISH_VOICE_ID_ZENITSU: "v",
    FISH_TTS_MODEL: "s2.1-pro-fre", // one character short
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(settings?.model, DEFAULT_FISH_MODEL);
  assert.equal(settings?.model, "s3-pro-free");
});

test("the model header is always sent explicitly", async () => {
  const fake = fakeFetch(
    () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } }),
  );
  await speak({ text: TEXT, config: config(), fetchImpl: fake.fetchImpl });
  const headers = fake.calls[0].init.headers as Record<string, string>;
  // Omitting this header is what triggers the paid fallback.
  assert.equal(headers.model, "s3-pro-free");
  assert.match(headers.Authorization, /^Bearer /);
});

test("a paid model id on the config object is refused before any request", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  const result = await speak({
    text: TEXT,
    config: { apiKey: "k", referenceId: "v", model: "s2.1-pro" } as never,
    fetchImpl: fake.fetchImpl,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "unknown_model");
  // The important assertion: no request was made at all.
  assert.equal(fake.calls.length, 0);
});

// ---------------------------------------------------------------------------------------
// No invented voice
// ---------------------------------------------------------------------------------------

test("no key means no audio, and the reason names the variable", async () => {
  const result = await speak({ text: TEXT, config: null as never });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "not_configured");
  assert.match(result.message, /FISH_API_KEY/);
});

test("no voice id means no audio rather than an arbitrary voice", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  const result = await speak({
    text: TEXT,
    config: { apiKey: "k", referenceId: null, model: DEFAULT_FISH_MODEL },
    fetchImpl: fake.fetchImpl,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "not_configured");
  assert.match(result.message, /FISH_VOICE_ID_ZENITSU/);
  assert.equal(fake.calls.length, 0);
});

test("a blank voice id is treated as missing", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  const result = await speak({ text: TEXT, config: config({ referenceId: "   " }), fetchImpl: fake.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(fake.calls.length, 0);
});

test("the configured voice is the one sent", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([1, 2]), { status: 200 }));
  await speak({ text: TEXT, config: config({ referenceId: "owner-chosen-voice" }), fetchImpl: fake.fetchImpl });
  const body = JSON.parse(String(fake.calls[0].init.body)) as { reference_id: string };
  assert.equal(body.reference_id, "owner-chosen-voice");
});

// ---------------------------------------------------------------------------------------
// Request shape
// ---------------------------------------------------------------------------------------

test("naira and figures are normalised for speech", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([1, 2]), { status: 200 }));
  await speak({ text: TEXT, config: config(), fetchImpl: fake.fetchImpl });
  const body = JSON.parse(String(fake.calls[0].init.body)) as { normalize: boolean; format: string };
  // Without this, ₦120,000 is read as a run of symbols.
  assert.equal(body.normalize, true);
  assert.equal(body.format, "mp3");
});

test("oversized text is refused here rather than by the provider", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  const result = await speak({ text: "a".repeat(MAX_TTS_CHARS + 1), config: config(), fetchImpl: fake.fetchImpl });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "rejected");
  assert.equal(fake.calls.length, 0);
});

test("successful audio is returned as bytes with its content type", async () => {
  const fake = fakeFetch(
    () => new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { "content-type": "audio/mpeg" } }),
  );
  const result = await speak({ text: TEXT, config: config(), fetchImpl: fake.fetchImpl });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.audio.byteLength, 3);
  assert.equal(result.contentType, "audio/mpeg");
  assert.equal(result.model, "s3-pro-free");
});

// ---------------------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------------------

test("a rate limit is transient, a bad request is not", async () => {
  const limited = fakeFetch(() => new Response(JSON.stringify({ message: "slow down" }), { status: 429 }));
  const rateLimited = await speak({ text: TEXT, config: config(), fetchImpl: limited.fetchImpl });
  assert.equal(rateLimited.ok, false);
  if (!rateLimited.ok) assert.equal(rateLimited.failure, "provider_error");

  const bad = fakeFetch(() => new Response(JSON.stringify({ message: "text is required" }), { status: 400 }));
  const rejected = await speak({ text: TEXT, config: config(), fetchImpl: bad.fetchImpl });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.failure, "rejected");
    assert.match(rejected.message, /text is required/);
  }
});

test("an empty audio body is a failure, not silent success", async () => {
  const fake = fakeFetch(() => new Response(new Uint8Array([]), { status: 200 }));
  const result = await speak({ text: TEXT, config: config(), fetchImpl: fake.fetchImpl });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.failure, "provider_error");
});

test("the adapter never throws, even when fetch does", async () => {
  const result = await speak({
    text: TEXT,
    config: config(),
    fetchImpl: (async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.failure, "provider_error");
});

test("an abort is reported as a timeout", async () => {
  const result = await speak({
    text: TEXT,
    config: config(),
    timeoutMs: 5,
    fetchImpl: ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })) as unknown as typeof fetch,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.failure, "timeout");
});

test("a 401 says the credential was rejected and never leaks the key", async () => {
  // The failure that started this: `Fish Audio refused the request (401): Invalid Token`
  // named the symptom and nothing else. A 401 has three common causes — mistyped key,
  // revoked key, key from a different account than the voice id — and the message has to
  // point at the credential rather than leaving the reader to guess.
  const secret = "abc123supersecretkeyvalue";
  const result = await speak({
    text: "A briefing.",
    referenceId: "voice-1",
    config: { apiKey: secret, referenceId: "voice-1", model: "s2.1-pro-free" },
    fetchImpl: async () =>
      new Response(JSON.stringify({ status: 401, message: "Invalid Token" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 401);
  assert.match(result.message, /Invalid Token/);
  assert.match(result.message, /credential itself was rejected/);
  assert.match(result.message, /FISH_API_KEY/);

  // It names the key's shape so an empty or placeholder value is visible...
  assert.match(result.message, /25 characters/);
  // ...but never the key, and never its tail, which would be enough to confirm a guess.
  assert.ok(!result.message.includes(secret), "the key must never appear in the message");
  assert.ok(!result.message.includes("secretkeyvalue"), "nor any tail of it");
});

test("a rejected key is described by shape, never by value", () => {
  assert.equal(describeKeyShape("   "), "empty");
  assert.match(describeKeyShape("  abcdef  "), /6 characters.*surrounding whitespace/);
  const described = describeKeyShape("xyzzy-plain");
  assert.ok(!described.includes("xyzzy-plain"));
  assert.ok(!described.includes("plain"));
});

test("the default model is the free S3 tier, never the paid one", () => {
  // The provider's fallback for an omitted or unrecognised model header is `s3-pro`, a
  // paid model. So the default matters more than it looks: it has to be the free id of
  // the same model, not the paid id and not a retired one.
  assert.equal(DEFAULT_FISH_MODEL, "s3-pro-free");
  assert.ok(!DEFAULT_FISH_MODEL.includes("s2.1"), "the s2.1 free tier ended 2026-11-30");

  // And the paid ids still cannot be reached, by omission or by configuration.
  for (const paid of ["s3-pro", "s2.1-pro", "s2-pro", "drama-3"]) {
    assert.ok(!isFreeFishModel(paid), `${paid} is paid and must be refused`);
  }
});

test("an unset model resolves to the free tier, not to the provider's paid default", () => {
  const config = readFishConfig({
    FISH_API_KEY: "k",
    FISH_VOICE_ID_ZENITSU: "v",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config?.model, "s3-pro-free");
});

test("using the retired s2.1 free tier warns rather than failing silently", () => {
  // Still accepted, so a deployment that already set it keeps working — but it was
  // announced free only through 2026-11-30, and sitting on it quietly is how the first
  // unexpected invoice happens.
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: string) => warnings.push(String(message));
  try {
    const config = readFishConfig({
      FISH_API_KEY: "k",
      FISH_VOICE_ID_ZENITSU: "v",
      FISH_TTS_MODEL: "s2.1-pro-free",
    } as unknown as NodeJS.ProcessEnv);
    assert.equal(config?.model, "s2.1-pro-free", "honoured, not silently rewritten");
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /s2\.1-pro-free/);
  assert.match(warnings[0]!, /2026-11-30/);
  assert.match(warnings[0]!, /s3-pro-free/, "and says what to use instead");
});
