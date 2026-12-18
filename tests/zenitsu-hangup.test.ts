/**
 * Part 1 (deterministic self-hangup): detection phrases, the turn-route ordering
 * (detect BEFORE any AI generation, claim `ended` only after the database confirms),
 * and the browser `endCall` contract — validate the PATCH, retry once, and never
 * display a successful server-side hangup when the request failed.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { detectHangupRequest, HANGUP_GOODBYE } from "../src/lib/server/zenitsu/hangup";

const turnRoute = readFileSync("src/app/api/zenitsu/call/turn/route.ts", "utf8");
const callPage = readFileSync("src/app/(admin)/zenitsu/call/page.tsx", "utf8");

describe("hangup detection phrases", () => {
  it("recognises every phrasing from the requirement", () => {
    const phrases = [
      "End the call.",
      "Hang up",
      "Hangup",
      "Hang-up now",
      "Disconnect now",
      "Goodbye, end the call",
      "Zenitsu, terminate this call",
      "I want to end this conversation",
      "That's all for now, end the call",
      "Let's end the call",
      "You can hang up",
      "Please end this call",
      "end our call",
      "stop the call",
      "call it quits",
      "That is all for now.",
      "Goodbye.",
      "Bye!",
    ];
    for (const phrase of phrases) {
      assert.equal(detectHangupRequest(phrase), true, `should detect: ${phrase}`);
    }
  });

  it("never fires on ordinary business questions or customer instructions", () => {
    const safe = [
      "",
      "   ",
      "What is the revenue this month?",
      "How many products do we have?",
      "How is order NX-1004 doing?",
      "Send a goodbye message to the customer for their delivery",
      "End the sale campaign on Friday",
      "What does the end call button do?",
      "Which supplier delivers fastest?",
      "Show me low stock products",
    ];
    for (const text of safe) {
      assert.equal(detectHangupRequest(text), false, `must not detect: ${text}`);
    }
  });

  it("a bare goodbye counts only at the end of the utterance", () => {
    assert.equal(detectHangupRequest("say goodbye to the customer now"), false);
    assert.equal(detectHangupRequest("hello good morning"), false);
    assert.equal(detectHangupRequest("all done, goodbye"), true);
  });

  it("has a short, honest goodbye line", () => {
    assert.ok(HANGUP_GOODBYE.includes("ended"));
    assert.ok(HANGUP_GOODBYE.length < 80);
  });
});

describe("turn route: detection runs before the AI generation, end only after DB confirm", () => {
  it("checks the transcript BEFORE runZenitsuTurn", () => {
    const detectIdx = turnRoute.indexOf("detectHangupRequest(text)");
    const turnIdx = turnRoute.indexOf("runZenitsuTurn({");
    assert.ok(detectIdx > 0, "detection present");
    assert.ok(turnIdx > 0, "turn runner present");
    assert.ok(detectIdx < turnIdx, "hangup detection must run before any AI generation");
  });

  it("ends through the secure nextvo_call_end RPC and then confirms ended_at", () => {
    const detectIdx = turnRoute.indexOf("detectHangupRequest(text)");
    const endIdx = turnRoute.indexOf('rpc("nextvo_call_end"', detectIdx);
    const confirmIdx = turnRoute.indexOf("confirmedRow?.ended_at", detectIdx);
    const claimIdx = turnRoute.indexOf("ended: true", detectIdx);
    assert.ok(endIdx > detectIdx, "the RPC runs after detection");
    assert.ok(confirmIdx > endIdx, "ended_at is read back from the database");
    assert.ok(claimIdx > confirmIdx, "`ended: true` is only returned after the confirmation");
  });

  it("returns an honest error — never `ended` — when the RPC or the confirmation fails", () => {
    const detectBlock = turnRoute.slice(
      turnRoute.indexOf("if (detectHangupRequest(text))"),
      turnRoute.indexOf("runZenitsuTurn({"),
    );
    assert.ok(detectBlock.includes("The call could not be ended"), "RPC failure is surfaced");
    assert.ok(detectBlock.includes("could not be confirmed"), "missing confirmation is surfaced");
    // Both failure paths return a 500 with no ended flag.
    const errorReturns = detectBlock.match(/return json\(\{ error:/g) ?? [];
    assert.ok(errorReturns.length >= 2, "both failure paths return an error response");
    assert.ok(!/error:[^\n]*ended:\s*true/.test(detectBlock), "an error response never claims ended");
  });

  it("records the goodbye while the session is still live (before the end RPC)", () => {
    const detectBlock = turnRoute.slice(
      turnRoute.indexOf("if (detectHangupRequest(text))"),
      turnRoute.indexOf("runZenitsuTurn({"),
    );
    const goodbyeIdx = detectBlock.indexOf("HANGUP_GOODBYE");
    const endIdx = detectBlock.indexOf('rpc("nextvo_call_end"');
    assert.ok(goodbyeIdx > 0 && endIdx > goodbyeIdx, "goodbye turn is written before nextvo_call_end");
  });

  it("is session-scoped: id comes from the authenticated body, never the model", () => {
    assert.ok(turnRoute.includes("p_id: sessionId"), "RPC receives the authenticated session id");
    assert.ok(!turnRoute.includes("p_id: text"), "never derived from transcript text");
  });
});

describe("browser endCall: validates the PATCH, retries, never fakes success", () => {
  const block = callPage.slice(
    callPage.indexOf("const endCall"),
    callPage.indexOf("}, []);", callPage.indexOf("const endCall")),
  );

  it("silences mic and playback before the network call", () => {
    const stopIdx = block.indexOf("playerRef.current?.stop()");
    const fetchIdx = block.indexOf('fetch("/api/zenitsu/call"');
    assert.ok(stopIdx >= 0 && fetchIdx > stopIdx, "local teardown happens before the PATCH");
    assert.ok(block.indexOf("controllerRef.current?.stop()") < fetchIdx, "recognition stops before the PATCH");
  });

  it("checks response.ok and retries the idempotent end once", () => {
    assert.ok(block.includes("if (response.ok)"), "the response status is checked");
    assert.ok(block.includes("attempt < 2"), "one automatic retry");
    assert.ok(block.includes("endedRef.current = false"), "a failed end re-arms the button for manual retry");
  });

  it("only reaches the ended state on a confirmed response (or with no session)", () => {
    const failureTail = block.slice(block.indexOf("Both attempts failed"));
    assert.ok(failureTail.length > 0, "the failure path exists");
    assert.ok(!failureTail.includes('setState("ended")'), "the failure tail never claims the call ended");
    assert.ok(failureTail.includes('setState("live")'), "failure returns to live controls with the error shown");
    assert.ok(failureTail.includes("press End call to retry"), "the owner is told how to recover");
    const okIdx = block.indexOf("if (response.ok)");
    assert.ok(okIdx > 0, "the ok gate exists");
    assert.ok(
      block.slice(okIdx).includes('setState("ended")'),
      "the ended state is only reached through the response.ok gate",
    );
  });

  it("deduplicates concurrent ends", () => {
    assert.ok(block.includes("if (endedRef.current) return;"), "a second call is a no-op while one is in flight");
  });
});
