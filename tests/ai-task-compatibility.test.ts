/**
 * Part 5 core — task-aware model compatibility (the confirmed defect) plus strict
 * mode and requested-vs-actual reporting.
 *
 * The defect: the panel tested models with `task: "classification"` while chats and
 * calls run `conversation`. A model eligible for classification but not conversation
 * (nvidia/nemotron-3.5-bolt-e4b) passed the test, was saved as the preference, and the
 * gateway then silently ignored it — saved preference ≠ runtime model.
 *
 * Now: the test runs the task that matters (default conversation), save is gated on
 * conversation eligibility with an explanation, the gateway reports a skipped
 * preference with its reason, and strict mode fails visibly instead of substituting.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { isEligible, candidatesFor, MODELS } from "../src/lib/server/ai/registry";
import { generate } from "../src/lib/server/ai/gateway";
import { parseModelRow } from "../src/lib/ai-model-panel";
import type { AiTask } from "../src/lib/server/ai/types";

const routeSrc = readFileSync("src/app/api/ai/models/route.ts", "utf8");
const gatewaySrc = readFileSync("src/lib/server/ai/gateway.ts", "utf8");
const conversationSrc = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");
const chatRouteSrc = readFileSync("src/app/api/zenitsu/chat/route.ts", "utf8");
const callTurnSrc = readFileSync("src/app/api/zenitsu/call/turn/route.ts", "utf8");
const chatPageSrc = readFileSync("src/app/(admin)/zenitsu/page.tsx", "utf8");
const callPageSrc = readFileSync("src/app/(admin)/zenitsu/call/page.tsx", "utf8");
const settingsSrc = readFileSync("src/lib/zenitsu-settings.ts", "utf8");

const always = (task: AiTask) => ({ providerAvailable: () => true, allowPaid: false, task });
const never = (task: AiTask) => ({ providerAvailable: () => false, allowPaid: false, task });

describe("the confirmed defect, pinned as a fixture", () => {
  it("bolt is eligible for classification but NOT for conversation", () => {
    const bolt = MODELS.find((model) => model.id === "nvidia/nemotron-3.5-bolt-e4b");
    assert.ok(bolt, "the fixture model exists in the registry");
    assert.equal(isEligible(bolt, always("classification")), true, "classification: eligible");
    assert.equal(isEligible(bolt, always("conversation")), false, "conversation: NOT eligible");
  });

  it("the conversation candidate chain never contains bolt", () => {
    const chain = candidatesFor("conversation", always("conversation")).map((model) => model.id);
    assert.ok(chain.length > 0, "a conversation chain exists");
    assert.ok(!chain.includes("nvidia/nemotron-3.5-bolt-e4b"), "an ineligible model is not in the chain");
    assert.ok(chain.includes("nvidia/nemotron-3.5-lightning-30b-a3b"), "the conversation-capable model is");
  });

  it("eligibility still refuses unavailable providers and paid models", () => {
    const lightning = MODELS.find((model) => model.id === "nvidia/nemotron-3.5-lightning-30b-a3b")!;
    assert.equal(isEligible(lightning, never("conversation")), false, "provider unavailable");
    assert.equal(
      isEligible(lightning, { providerAvailable: () => true, allowPaid: false, task: "conversation" }),
      true,
    );
  });
});

describe("/api/ai/models — tests and saves run the task that matters", () => {
  it("defaults the test task to conversation, never classification", () => {
    assert.ok(routeSrc.includes('let task: (typeof AI_TASKS)[number] = "conversation";'), "default is conversation");
    assert.ok(!routeSrc.includes('task: "classification"'), "the classification-only test is gone");
    assert.ok(routeSrc.includes('      task,\n      agent: "zenitsu",'), "the generate call uses the resolved task");
  });

  it("rejects a save whose model cannot converse, and says why", () => {
    assert.ok(routeSrc.includes('action === "save" && !supportedTasks.conversation'), "save gate exists");
    assert.ok(
      routeSrc.includes("every chat and call would ignore it"),
      "the rejection explains the exact failure mode",
    );
    assert.ok(routeSrc.includes("It is eligible for:"), "the rejection lists the tasks it IS good for");
  });

  it("reports per-task support with test and save results", () => {
    assert.ok(routeSrc.includes("const supportedTasks"), "supportedTasks is computed");
    assert.ok(routeSrc.includes("task, supportedTasks }"), "responses carry task + supportedTasks");
  });

  it("validates a caller-supplied task against AI_TASKS", () => {
    assert.ok(routeSrc.includes("task must be one of:"), "unknown tasks are refused");
  });
});

describe("gateway: strict mode and requested-vs-actual reporting", () => {
  it("strict mode fails visibly on an ineligible selection — no substitution", async () => {
    const result = await generate(
      {
        task: "conversation",
        agent: "zenitsu",
        messages: [{ role: "user", content: "hi" }],
        forceModel: { provider: "nvidia", id: "nvidia/nemotron-3.5-bolt-e4b" },
        strictModel: true,
      },
      { env: {} as NodeJS.ProcessEnv },
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.failure, "strict_model_unavailable");
    assert.ok(result.message.includes("conversation"), "names the task");
    assert.ok(result.message.includes("No other model was tried"), "states that nothing was substituted");
    assert.equal(result.requested?.used, false, "the skipped preference is reported");
  });

  it("without strict mode the same selection degrades to an honest no-model failure", async () => {
    const result = await generate(
      {
        task: "conversation",
        agent: "zenitsu",
        messages: [{ role: "user", content: "hi" }],
        forceModel: { provider: "nvidia", id: "nvidia/nemotron-3.5-bolt-e4b" },
      },
      { env: {} as NodeJS.ProcessEnv },
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.failure, "no_eligible_model", "automatic mode keeps the safe chain behaviour");
  });

  it("the gateway source reports requested info on success and explains skips", () => {
    assert.ok(gatewaySrc.includes('failure: "strict_model_unavailable"'), "strict failure exists in both runners");
    assert.ok(gatewaySrc.includes("is not eligible for the"), "the skip reason names ineligibility");
    const successReturns = gatewaySrc.match(/fallbackUsed: attempts\.length > 1,\n\s*requested: requestedInfo,/g) ?? [];
    assert.equal(successReturns.length, 2, "both the chat runner and the stream runner report requested");
  });

  it("the saved preference reaches the gateway with strict mode attached", () => {
    assert.ok(conversationSrc.includes("strictModel: settings.modelStrict"), "strict flag is passed through");
    assert.ok(conversationSrc.includes("forceModel: settings.modelChoice"), "the preference is still passed");
  });
});

describe("actual-model reporting reaches every surface", () => {
  it("conversation results carry model, fallback and requested", () => {
    assert.ok(conversationSrc.includes("fallbackUsed: result.fallbackUsed"), "converse propagates fallback");
    assert.ok(conversationSrc.includes("requested: result.requested"), "converse propagates requested");
    assert.ok(conversationSrc.includes("model: result.model"), "turn results carry the model");
  });

  it("chat responses (json + SSE) expose provider, model, fallback and requested", () => {
    const jsonBlock = chatRouteSrc.slice(
      chatRouteSrc.indexOf("reply: result.reply"),
      chatRouteSrc.indexOf("stored,", chatRouteSrc.indexOf("reply: result.reply")),
    );
    assert.ok(jsonBlock.includes("fallbackUsed"), "json response has fallbackUsed");
    assert.ok(jsonBlock.includes("requested"), "json response has requested");
    // Every streamed done event must carry the reporting fields — the live turn's and
    // the idempotent replay's. A replayed answer reports fallbackUsed:false with no
    // model attempts of its own; what must never happen is a done event without them.
    const doneMarks = [...chatRouteSrc.matchAll(/type: "done"/g)];
    assert.ok(doneMarks.length >= 2, "expected the live done event and the replay done event");
    for (const mark of doneMarks) {
      const start = mark.index ?? -1;
      const emitBlock = chatRouteSrc.slice(start, chatRouteSrc.indexOf("tool_results", start));
      assert.ok(emitBlock.includes("fallbackUsed"), "a streamed done event is missing fallbackUsed");
      assert.ok(emitBlock.includes("requested"), "a streamed done event is missing requested");
    }
  });

  it("call turns expose model, fallback and requested", () => {
    assert.ok(callTurnSrc.includes("model: answer.model ?? null"), "call response has model");
    assert.ok(callTurnSrc.includes("fallbackUsed: answer.fallbackUsed ?? false"), "call response has fallback");
    assert.ok(callTurnSrc.includes("requested: answer.requested ?? null"), "call response has requested");
  });

  it("both call surfaces render the visible indicator", () => {
    assert.ok(chatPageSrc.includes("Zenitsu is currently using:"), "chat shows the indicator");
    assert.ok(chatPageSrc.includes("your saved model was not used"), "chat explains a skipped preference");
    assert.ok(callPageSrc.includes("Zenitsu is currently using:"), "the call shows the indicator");
    assert.ok(callPageSrc.includes("your saved model was not used"), "the call explains a skipped preference");
  });
});

describe("strict flag persistence", () => {
  it("parseModelRow reads a stored strict flag and defaults to off", () => {
    assert.equal(parseModelRow({ preferred: null, lastKnownGood: null }).strict, false, "default is the safe mode");
    assert.equal(
      parseModelRow({ preferred: { provider: "nvidia", id: "x" }, lastKnownGood: null, strict: true }).strict,
      true,
      "stored true is preserved",
    );
    assert.equal(
      parseModelRow({ preferred: { provider: "nvidia", id: "x" }, lastKnownGood: null, strict: "yes" }).strict,
      false,
      "a malformed flag degrades to automatic mode, not to a crash",
    );
  });

  it("loadZenitsuSettings merges the model row's strict flag into turn settings", () => {
    assert.ok(settingsSrc.includes("settings.modelStrict = parsedModel.strict"), "merged at load time");
    assert.ok(settingsSrc.includes("modelStrict: false"), "default is automatic fallback");
  });

  it("the route writes strict back on save without dropping it on revert", () => {
    assert.ok(routeSrc.includes("strict: parsed.data.strict ?? row.strict"), "save updates strict");
    assert.ok(routeSrc.includes("lastKnownGood: row.lastKnownGood, strict: row.strict"), "revert keeps strict");
  });
});
