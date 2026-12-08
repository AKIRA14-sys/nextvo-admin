import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  BRIEFING_INSTRUCTIONS,
  ZENITSU_ANALYSIS_PROMPT,
  ZENITSU_CHAT_TASK_BLOCK,
  ZENITSU_IDENTITY,
  ZENITSU_INTEGRITY,
  ZENITSU_NAME,
  ZENITSU_SYSTEM_PROMPT,
  zenitsuPrompt,
} from "../src/lib/server/zenitsu/agent";

/**
 * STEP 5 — one assistant, one voice.
 *
 * The requirement is that the personality lives in a single centralised prompt. The
 * failure mode is not "the prompt is badly written"; it is that a second surface quietly
 * writes its own voice, and the assistant starts sounding like two people. Before this
 * stage that had already happened: the chat had the Jarvis register and the briefings —
 * the messages the owner reads twice a day — had none of it.
 *
 * So these tests are mostly about composition: every surface must build from the shared
 * layers, and no call site may write its own manner.
 */

// -------------------------------------------------------------------------------------
// The layers exist and say the things that matter
// -------------------------------------------------------------------------------------

test("the identity layer carries the register and the address", () => {
  assert.match(ZENITSU_IDENTITY, new RegExp(ZENITSU_NAME));
  assert.match(ZENITSU_IDENTITY, /chief of staff/, "the register is named, not left to chance");
  assert.match(ZENITSU_IDENTITY, /"sir"/, "the address is specified once, here");
  assert.match(ZENITSU_IDENTITY, /Never use exclamation marks/);
});

test("the integrity layer carries both rules and the money rules", () => {
  assert.match(ZENITSU_INTEGRITY, /NEVER invent a number/);
  assert.match(ZENITSU_INTEGRITY, /NEVER claim an action was completed/);
  assert.match(ZENITSU_INTEGRITY, /verified payments/i);
  assert.match(ZENITSU_INTEGRITY, /You do not spend money/);
});

test("the personality is not split across surfaces", () => {
  // One identity, one integrity block. If a future change adds a second "Manner"
  // section elsewhere, this is the line that notices.
  assert.equal(ZENITSU_IDENTITY.includes("## Manner"), true);
  assert.equal(ZENITSU_SYSTEM_PROMPT.split("## Manner").length, 2, "exactly one manner section in the chat prompt");
  assert.equal(BRIEFING_INSTRUCTIONS.split("## Manner").length, 2, "exactly one in the briefing prompt");
  assert.equal(ZENITSU_ANALYSIS_PROMPT.split("## Manner").length, 2, "exactly one in the analysis prompt");
});

// -------------------------------------------------------------------------------------
// Every surface composes the shared layers
// -------------------------------------------------------------------------------------

test("the chat prompt is identity + integrity + the chat task", () => {
  assert.ok(ZENITSU_SYSTEM_PROMPT.includes(ZENITSU_IDENTITY));
  assert.ok(ZENITSU_SYSTEM_PROMPT.includes(ZENITSU_INTEGRITY));
  assert.ok(ZENITSU_SYSTEM_PROMPT.includes(ZENITSU_CHAT_TASK_BLOCK));
});

test("the briefing prompt carries the same voice as the chat", () => {
  // This is the actual Stage 5 fix: before it, a briefing was generated from
  // BRIEFING_INSTRUCTIONS alone and sounded like a different assistant.
  assert.ok(BRIEFING_INSTRUCTIONS.includes(ZENITSU_IDENTITY), "the briefing must sound like Zenitsu");
  assert.ok(BRIEFING_INSTRUCTIONS.includes(ZENITSU_INTEGRITY), "and obey the same rules");
  assert.match(BRIEFING_INSTRUCTIONS, /Structure it as:/, "with its own structure on top");
});

test("the analysis prompt carries the same voice again", () => {
  assert.ok(ZENITSU_ANALYSIS_PROMPT.includes(ZENITSU_IDENTITY));
  assert.ok(ZENITSU_ANALYSIS_PROMPT.includes(ZENITSU_INTEGRITY));
});

test("the layers come before the task, so the rules are read first", () => {
  for (const prompt of [ZENITSU_SYSTEM_PROMPT, BRIEFING_INSTRUCTIONS, ZENITSU_ANALYSIS_PROMPT]) {
    const identityAt = prompt.indexOf("## Manner");
    const taskAt = prompt.indexOf("## This task");
    assert.ok(identityAt !== -1 && taskAt !== -1);
    assert.ok(identityAt < taskAt, "the voice and the rules must precede the task description");
  }
});

test("composing twice is idempotent in structure", () => {
  const once = zenitsuPrompt(ZENITSU_CHAT_TASK_BLOCK);
  const twice = zenitsuPrompt(ZENITSU_CHAT_TASK_BLOCK);
  assert.equal(once, twice, "no timestamps or randomness may leak into the prompt");
});

// -------------------------------------------------------------------------------------
// No call site invents its own voice
// -------------------------------------------------------------------------------------

/** Every .ts/.tsx file under a directory. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
}

test("no route writes a second personality", () => {
  // A prompt assembled inline at a call site is how the first split happened. Only
  // agent.ts may define Zenitsu's voice; every other file imports it.
  const files = sourceFiles(join(process.cwd(), "src"));
  const offenders: string[] = [];

  for (const file of files) {
    if (file.endsWith(join("zenitsu", "agent.ts"))) continue;
    const source = readFileSync(file, "utf8");
    // Look for a system message being built with personality words in it.
    const buildsSystemMessage = /role:\s*["']system["']/.test(source);
    if (!buildsSystemMessage) continue;
    const writesVoice = /chief of staff|Jarvis|## Manner|Never use exclamation marks/i.test(source);
    if (writesVoice) offenders.push(file.replace(process.cwd(), ""));
  }

  assert.deepEqual(offenders, [], "these files write their own voice instead of using zenitsuPrompt");
});

test("the briefing builds its system message from BRIEFING_INSTRUCTIONS", () => {
  const source = readFileSync(join(process.cwd(), "src", "lib", "server", "zenitsu", "briefing.ts"), "utf8");
  assert.match(source, /BRIEFING_INSTRUCTIONS/, "and therefore carries the shared voice");
});

test("the personality is expressed as data, not only as prompt wording", () => {
  // The prompt asks; the code guarantees. The permission lists must exist separately,
  // because a model that ignores the prompt must still be unable to act.
  const source = readFileSync(join(process.cwd(), "src", "lib", "server", "zenitsu", "agent.ts"), "utf8");
  assert.match(source, /ROUTINE_ACTIONS/);
  assert.match(source, /APPROVAL_REQUIRED_ACTIONS/);
  assert.match(source, /ZENITSU_PERMISSION_LEVEL/);
});
