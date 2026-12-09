import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Permissions-Policy: the microphone must be reachable where the feature is.
 *
 * This exists because of a real defect. `microphone=()` is not "deny third parties" — it is
 * an empty allowlist, which denies the page itself. The call screen was therefore unable to
 * capture audio regardless of what the browser's site settings said, and Stage 7's careful
 * permission handling could never run: the request was refused before the browser was asked.
 *
 * The header is the outermost gate. Everything built inside it is unreachable if it is
 * wrong, which is why it gets its own test.
 */

const config = readFileSync(join(process.cwd(), "next.config.ts"), "utf8");

/** Extracts `microphone=...` from every Permissions-Policy value in the config. */
function micDirectives(source: string): { source: string; directive: string }[] {
  const out: { source: string; directive: string }[] = [];
  // Each block is a `source: "..."` followed somewhere by a Permissions-Policy header.
  const blocks = source.split(/\n\s*\{\s*\n/).slice(1);
  for (const block of blocks) {
    const src = block.match(/source:\s*"([^"]+)"/)?.[1];
    const policy = block.match(/key:\s*"Permissions-Policy",\s*value:\s*"([^"]+)"/)?.[1];
    if (!src || !policy) continue;
    const mic = policy.match(/microphone=([^,]+)/)?.[1]?.trim();
    if (mic) out.push({ source: src, directive: mic });
  }
  return out;
}

test("the call screen is allowed to use the microphone", () => {
  const directives = micDirectives(config);
  assert.ok(directives.length > 0, "no Permissions-Policy block was found in next.config.ts");

  // The catch-all must permit the origin, or the feature cannot work anywhere.
  const catchAll = directives.find((entry) => entry.source === "/(.*)");
  assert.ok(catchAll, "there must be a catch-all header block");
  assert.equal(
    catchAll.directive,
    "(self)",
    "microphone=() disables the microphone for the page itself; it must be (self)",
  );
});

test("the microphone is not left open across the whole application", () => {
  // The fix must not turn into "microphone allowed everywhere". A route that has no call
  // screen has no reason to request one, and an iframe embedding the dashboard should not
  // inherit the capability.
  const directives = micDirectives(config);
  const narrowed = directives.filter((entry) => entry.source !== "/(.*)");
  assert.ok(narrowed.length > 0, "a narrowing block must re-close routes that are not the call screen");
  for (const entry of narrowed) {
    assert.equal(entry.directive, "()", `${entry.source} must not permit the microphone`);
  }
});

test("the narrowing pattern excludes exactly the Zenitsu pages", () => {
  const directives = micDirectives(config);
  const narrowing = directives.find((entry) => entry.source !== "/(.*)");
  assert.ok(narrowing);
  // A negative lookahead is the only way to express "everything except these" in a Next
  // `source` pattern; anything else would leave a gap or close the call screen itself.
  assert.match(narrowing.source, /^\/\(\(\?!zenitsu\)\.\*\)$/, "the pattern must exclude /zenitsu and its children");
});

test("camera and geolocation stay closed everywhere", () => {
  // Nothing in this application uses either, so both remain an empty allowlist on every
  // route. A widened camera directive would be a silent capability grant.
  const policies = [...config.matchAll(/value:\s*"([^"]*camera=[^"]*)"/g)].map((match) => match[1]);
  assert.ok(policies.length > 0, "expected Permissions-Policy values in the config");
  for (const policy of policies) {
    assert.match(policy, /camera=\(\)/, `camera must stay disabled: ${policy}`);
    assert.match(policy, /geolocation=\(\)/, `geolocation must stay disabled: ${policy}`);
  }
});

test("the call screen still requests the microphone for real", () => {
  // The header permits the capability; the page must still ask for it. If either half is
  // removed the other becomes meaningless, so both are asserted together.
  const page = readFileSync(join(process.cwd(), "src", "app", "(admin)", "zenitsu", "call", "page.tsx"), "utf8");
  assert.match(page, /requestMicrophone\(/);
  assert.match(page, /getUserMedia/);
});
