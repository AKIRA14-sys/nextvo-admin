/**
 * Deterministic hangup detection — call control that does not depend on the model.
 *
 * The `end_current_call` tool is still the model's way to hang up, but an essential
 * control function cannot wait for a language model to notice, parse and choose a tool
 * call correctly on every phrasing. So the turn route checks the owner's transcript
 * against these patterns BEFORE spending a generation: a recognised request ends the
 * session through the same secure `nextvo_call_end` RPC the tool and the red button
 * use, and the response claims an end only after the database confirms it.
 *
 * Patterns are deliberately conservative: they match how a person ends a call, and
 * they never fire on ordinary business questions. Detection runs only on the owner's
 * own turn text — never on model output — so a quoted "goodbye" inside an answer
 * cannot end anything.
 */

const PATTERNS: readonly RegExp[] = [
  // "hang up", "hangup", "hang-up"
  /\bhang[\s-]?ups?\b/i,
  // "end the call", "end this call", "end our call" — an article is required so
  // a question about "the end call button" can never trigger a hangup.
  /\bend\s+(?:the\s+|this\s+|our\s+)(?:phone\s+|video\s+)?call\b/i,
  // "disconnect now", "disconnect"
  /\bdisconnect(?:\s+now)?\b/i,
  // "terminate this call", "terminate the call", "terminate call"
  /\bterminate(?:\s+this|\s+the)?\s+call\b/i,
  // "end this conversation", "end the conversation"
  /\bend\s+(?:this|our|the)\s+conversation\b/i,
  // "call it quits"
  /\bcall\s+it\s+quits\b/i,
  // "stop the call" / "stop this call"
  /\bstop\s+(?:the|this)\s+call\b/i,
  // "that's all for now" / "that is all for now" — a wrap-up signal on a call
  /\bthat(?:'s|\s+is)\s+all\s+for\s+now\b/i,
];

/**
 * A bare goodbye only counts at the end of the utterance: "goodbye, end the call" is
 * covered by the end-call pattern, while "send a goodbye message to the customer" is
 * an instruction about a customer and must never hang up.
 */
const TRAILING_GOODBYE = /\b(?:goodbye|bye|good\s+bye)\b[.!?\s]*$/i;

/** True when the owner's text is a request to end the current call. */
export function detectHangupRequest(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (TRAILING_GOODBYE.test(trimmed)) return true;
  return PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** The short goodbye spoken after a deterministic hangup. Never claims more than "ended". */
export const HANGUP_GOODBYE = "Goodbye — the call has ended.";
