import type { SupabaseClient } from "@supabase/supabase-js";
import { generate, generateStream, type GatewayOptions } from "../ai/gateway";
import type { AiMessage } from "../ai/types";
import { ZENITSU_CHAT_TASK, ZENITSU_SYSTEM_PROMPT } from "./agent";
import { addressRule, DEFAULT_ZENITSU_SETTINGS, instructionsBlock, type ZenitsuSettings } from "@/lib/zenitsu-settings";
import { describeTools, runTool, TOOL_DEFINITIONS, type ToolCall, type ToolName, type ToolResult } from "./tools";

/**
 * The Zenitsu conversation loop.
 *
 * A turn may require several model calls: the model asks for a tool, the tool answers,
 * the model asks for another. This loop bounds that, because an unbounded tool loop is
 * how a chat message becomes twenty provider requests.
 *
 * The important design decision is that **tool results are appended as
 * `assistant`/`tool` turns containing JSON, not prose**. The model is then answering
 * from a record it cannot rewrite. If a tool failed, the model sees
 * `data_available: false` and a reason, which is harder to turn into a confident
 * fabrication than an empty array.
 */

/**
 * Tools that read the shop's real figures.
 *
 * `request_approval` is excluded: it is an action, not evidence, so a turn that only asked
 * for approval must not be reported as having data behind it.
 */
const BUSINESS_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "revenue_summary",
  "order_status_breakdown",
  "customer_registrations",
  "low_stock_products",
  "top_products",
  "orders_needing_attention",
  "catalog_summary",
]);

/**
 * Words that mean "this is about the shop's numbers".
 *
 * Deliberately conservative: it is only consulted when the model answered *without*
 * calling any tool. A false positive costs one honest "I could not read the figures"
 * instead of an invented revenue figure, which is the right way round. Greetings,
 * writing help and questions about Zenitsu itself do not match.
 */
const BUSINESS_QUESTION =
  /\b(revenue|sales?|sold|orders?|earn(?:ed|ings)?|made|make|profit|income|turnover|money|paid|payments?|customers?|products?|catalogue|catalog|inventory|stock|how (?:much|many)|total|report|figures?|numbers?|dashboard|today|yesterday|week|month|year|best.?sell\w*|top.?sell\w*|trend|compare|performance)\b/i;

function looksLikeBusinessQuestion(message: string): boolean {
  return BUSINESS_QUESTION.test(message);
}

/**
 * Tools the chat surface may use.
 *
 * Approval raising is included; nothing destructive is. The supplier-intelligence tools
 * are reads plus one prepare (`prepare_product_import`), so they belong here: they can
 * queue a candidate for the owner, and that is the whole of their write power.
 */
export const CHAT_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "revenue_summary",
  "order_status_breakdown",
  "customer_registrations",
  "low_stock_products",
  "top_products",
  "orders_needing_attention",
  "catalog_summary",
  "request_approval",
  "search_web_products",
  "research_product_market",
  "discover_supplier_products",
  "crawl_ebizan_products",
  "search_international_suppliers",
  "match_researched_products",
  "compare_supplier_prices",
  "get_supplier_product_details",
  "prepare_product_import",
  "get_product_import_reviews",
  "get_crawler_status",
]);

export const MAX_TOOL_ROUNDS = 4;

export type ConversationTurn = {
  role: "user" | "assistant";
  content: string;
};

export type ConversationResult =
  | {
      ok: true;
      reply: string;
      toolResults: ToolResult[];
      provider: string;
      model: string;
      rounds: number;
    }
  | { ok: false; message: string; failure: string; toolResults: ToolResult[] };

/**
 * Parses a tool call out of a model reply.
 *
 * Models are inconsistent about the shape even when told exactly what to produce, so
 * three forms are accepted: a fenced JSON block, a bare JSON object with a `tool` key,
 * and the same object nested under `tool_call`. Anything else is treated as the final
 * answer, which is the safe default — a reply that merely mentions a tool name is
 * prose, not a call.
 */
export function parseToolCall(text: string): ToolCall | null {
  const candidate = extractFirstJsonObject(text);
  if (!candidate) return null;
  const record = candidate as Record<string, unknown>;
  const nested = (record.tool_call ?? record.toolCall ?? record) as Record<string, unknown>;
  const name = nested.tool ?? nested.name;
  if (typeof name !== "string") return null;
  if (!TOOL_DEFINITIONS.some((tool) => tool.name === name)) return null;
  const argsRaw = nested.args ?? nested.arguments;
  const args =
    argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw)
      ? (argsRaw as Record<string, unknown>)
      : undefined;
  return { name: name as ToolName, args };
}

/**
 * Parses *all* the tool calls a single reply asks for.
 *
 * The protocol has always been one call per reply, but independent calls (a catalogue
 * lookup beside a stock lookup) cost a full model round each when serialised. A reply
 * may therefore ask for several, as `{"tools":[...]}`; anything else is treated as the
 * single-call form. The order of the returned array is the order the model wrote, and
 * results are reported back in that same order.
 */
export function parseToolCalls(text: string): ToolCall[] {
  const candidate = extractFirstJsonObject(text);
  if (!candidate) return [];
  const record = candidate as Record<string, unknown>;
  const list = record.tools ?? record.tool_calls ?? (Array.isArray(candidate) ? candidate : null);
  if (Array.isArray(list)) {
    const calls: ToolCall[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const inner = entry as Record<string, unknown>;
      const name = inner.tool ?? inner.name;
      if (typeof name !== "string" || !TOOL_DEFINITIONS.some((tool) => tool.name === name)) continue;
      const argsRaw = inner.args ?? inner.arguments;
      calls.push({
        name: name as ToolName,
        args:
          argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw)
            ? (argsRaw as Record<string, unknown>)
            : undefined,
      });
    }
    return calls;
  }
  const single = parseToolCall(text);
  return single ? [single] : [];
}

function extractFirstJsonObject(text: string): unknown | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /* next candidate */
    }
  }
  return null;
}

/** The instruction block telling the model how to ask for a tool. */
export function toolProtocol(allowed: ReadonlySet<ToolName>): string {
  return [
    "## Using tools",
    "When you need business data, reply with ONLY a JSON object and nothing else:",
    '  {"tool": "<name>", "args": {...}}',
    "You will receive the result, then continue. You may call at most 4 tools per reply.",
    "When you have what you need, reply in plain prose to the owner. Do not wrap a final",
    "answer in JSON.",
    "",
    "Available tools:",
    describeTools(allowed),
  ].join("\n");
}

export type ConversationOptions = {
  supabase: SupabaseClient;
  /**
   * Prior turns of THIS conversation, read from the database by the caller.
   *
   * Never taken from the request body: a browser-supplied transcript would let the client
   * author the model's memory of its own past answers.
   */
  history?: ConversationTurn[];
  /**
   * The owner's recorded memories, already rendered as a prompt block.
   *
   * Separate from `history` because the two are different kinds of evidence: history is
   * what was said in this thread, memory is what the owner stated once and expects Zenitsu
   * to still know. Keeping them in separate blocks lets the prompt describe each one's
   * reliability accurately.
   */
  memoryBlock?: string;
  /**
   * Owner-configured settings, read from `nextvo_store_settings` by the caller.
   *
   * Optional so every existing call site and test keeps working unchanged; absent means
   * the shipped defaults. The prompt additions are appended *after* the fixed layers so
   * the safety rules are read first and cannot be displaced by owner text.
   */
  settings?: ZenitsuSettings;
  /** The owner's new message. */
  message: string;
  /**
   * Which tools this surface may use. Absent means the full chat set.
   *
   * The call screen passes a smaller set, and this used to be ignored, so a surface could
   * not actually restrict what the assistant was offered.
   */
  allowed?: ReadonlySet<ToolName>;
  gateway?: GatewayOptions;
  now?: () => Date;
  maxRounds?: number;
  /**
   * Streaming sink for the *provisional* text of the round being generated.
   *
   * Provisional because a round that turns out to be a tool call must be discarded by
   * the consumer — hence `onToolRound`. The final reply is still returned in the result
   * and is the only text that may be persisted.
   */
  onDelta?: (delta: string) => void;
  /** Fires when a round resolves to tool calls, so the consumer drops provisional text. */
  onToolRound?: (toolNames: string[]) => void;
};

/** How many tool calls from one reply may run at the same time. */
export const MAX_PARALLEL_TOOLS = 4;

/**
 * Runs one reply's tool calls concurrently, keeping the model's order in the results.
 *
 * These calls are independent by construction: the model wrote them in a single
 * message, which means it wanted all of them, not one *after* another. A dependent
 * sequence is expressed as two rounds, and two rounds still run in order.
 *
 * Each tool already returns a failure result instead of throwing, so one broken tool
 * cannot take the others down; the caller sees per-tool availability.
 */
async function runToolsParallel(
  calls: ToolCall[],
  context: { supabase: SupabaseClient; now?: () => Date },
): Promise<ToolResult[]> {
  const results = new Array<ToolResult>(calls.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(calls.length, MAX_PARALLEL_TOOLS) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= calls.length) return;
      results[index] = await runTool(calls[index], context);
    }
  });
  await Promise.all(workers);
  return results;
}

/** The message shape a tool result takes in the transcript. */
function toolResultMessage(name: string, outcome: ToolResult): string {
  return [
    `Tool result for ${name}:`,
    JSON.stringify(outcome, null, 2),
    "",
    outcome.data_available
      ? "Continue. Use only these figures."
      : "This data could not be read. Tell the owner what is unavailable and why. Do not estimate.",
  ].join("\n");
}

/**
 * How many prior turns are included.
 *
 * Size is a deliberate compromise: enough for "how many of those were paid?" to resolve,
 * few enough that a long thread does not crowd the instructions out of the window or cost
 * a large prompt on every message. Older turns remain readable in the history panel.
 */
export const HISTORY_TURN_LIMIT = 8;

/**
 * Runs one owner turn.
 *
 * `history` is the prior conversation as plain text. It is deliberately not sent as a
 * provider-native history structure because the tool turns would have to be replayed
 * too, and replaying stale tool output invites the model to quote yesterday's revenue
 * as today's. Each turn re-reads what it needs.
 */
export async function converse(options: ConversationOptions): Promise<ConversationResult> {
  // The caller decides which tools this surface may use. This was hardcoded to CHAT_TOOLS,
  // so a call that passed a restricted set still received every chat tool — the parameter
  // was accepted and ignored.
  const allowed = options.allowed ?? CHAT_TOOLS;
  const now = options.now ?? (() => new Date());
  const maxRounds = options.maxRounds ?? MAX_TOOL_ROUNDS;

  // System prompt, then memory, then this thread's recent turns, then the new message.
  // Memory sits after the instructions so the rules are read first, and before the
  // transcript so a stated preference is understood as context rather than as something
  // just said in this conversation.
  const settings = options.settings ?? DEFAULT_ZENITSU_SETTINGS;
  const systemParts = [ZENITSU_SYSTEM_PROMPT, toolProtocol(allowed)];

  // The address rule sits directly after the fixed layers: it is a correction to how the
  // assistant speaks, so it must be read before any owner-supplied business context.
  const address = addressRule(settings);
  if (address) systemParts.push(address);

  // Owner instructions last, and explicitly subordinate. A form field must not be able to
  // talk the model out of the two rules it never breaks.
  const ownerInstructions = instructionsBlock(settings);
  if (ownerInstructions) systemParts.push(ownerInstructions);

  // A closing question is conversational on a chat screen and noise in a briefing, so it
  // is a setting rather than a fixed mannerism. Stated as a prohibition when off, because
  // telling a model what it may do is weaker than telling it what it may not.
  if (!settings.askClosingQuestion) {
    systemParts.push("You do not end a reply with a question. Finish on the answer or the recommendation.");
  }

  if (options.memoryBlock?.trim()) systemParts.push(options.memoryBlock.trim());

  const messages: AiMessage[] = [{ role: "system", content: systemParts.join("\n\n") }];

  // Recent history only; older turns stay on disk.
  for (const turn of (options.history ?? []).slice(-HISTORY_TURN_LIMIT)) {
    messages.push({ role: turn.role, content: turn.content });
  }
  messages.push({ role: "user", content: options.message });

  const toolResults: ToolResult[] = [];

  for (let round = 0; round < maxRounds; round += 1) {
    const request = {
      task: ZENITSU_CHAT_TASK,
      agent: "zenitsu" as const,
      messages,
      // Bounded by parseZenitsuSettings: a stored 40 arrives here as 1.
      temperature: settings.temperature,
      maxTokens: settings.maxReplyTokens,
    };

    // Streaming only when the caller asked for it: every other surface (briefings,
    // calls, analysis) wants one complete answer and must not pay for delta handling.
    const result = options.onDelta
      ? await generateStream(request, options.gateway, options.onDelta)
      : await generate(request, options.gateway);

    if (!result.ok) {
      return { ok: false, failure: result.failure, message: result.message, toolResults };
    }

    // One reply may ask for several independent tools; they run together and come back
    // in the order the model wrote them.
    const calls = parseToolCalls(result.text);
    if (calls.length === 0) {
      // No tool requested. This is only an acceptable answer to a question that does not
      // concern the shop's numbers.
      //
      // The bug this prevents: asked "how much did we make", the model answered from
      // nothing with a confident ₦1.4 million and nine orders, quoting no tool at all.
      // The turn was reported as a success, so the UI showed "Live data" while every
      // figure in it was invented. Real data exists — 18 products, 0 orders — and the
      // owner was told the opposite.
      //
      // A business question must be answered from a tool. If the model skipped the tool on
      // such a question, say so plainly rather than passing invention off as data.
      if (toolResults.length === 0 && looksLikeBusinessQuestion(options.message)) {
        return {
          ok: false,
          failure: "no_tool_data",
          message:
            "I could not read the shop's figures for that answer, and I will not guess them. Ask me again, or check the dashboard directly.",
          toolResults,
        };
      }

      return {
        ok: true,
        reply: result.text.trim(),
        toolResults,
        provider: result.provider,
        model: result.model,
        rounds: round + 1,
      };
    }

    // Record the model's request so the transcript stays coherent for the next round.
    messages.push({ role: "assistant", content: result.text });

    // Independent calls run concurrently; results are appended in the model's order so
    // "the second result" always means the second call the model made.
    const outcomes = await runToolsParallel(calls, { supabase: options.supabase, now });
    for (const [index, outcome] of outcomes.entries()) {
      toolResults.push(outcome);
      messages.push({ role: "user", content: toolResultMessage(calls[index].name, outcome) });
    }

    // The provisional text of this round was tool JSON, not prose: tell the consumer to
    // drop it before the next round starts streaming.
    options.onToolRound?.(calls.map((entry) => entry.name));
  }

  // The loop hit its ceiling. Returning the last tool data is honest; inventing a summary is not.
  return {
    ok: false,
    failure: "invalid_output",
    message:
      "Zenitsu kept requesting data without reaching an answer. The data it did read is below; try asking a narrower question.",
    toolResults,
  };
}

/**
 * A whole answer for one input, with history and memory loaded here rather than by the
 * caller.
 *
 * This exists so the call route does not reimplement "load the recent turns, load the
 * memories, run the loop" — a second copy of that assembly is how a channel quietly ends
 * up with a different assistant. It is deliberately the same engine as chat: same prompt,
 * same tools, same permission set. A call is a different way in, not a different Zenitsu.
 *
 * Returns a flattened answer. Failures are returned as text rather than thrown, because
 * on a call the owner is listening: an exception would reach them as silence.
 */
export async function runZenitsuTurn(options: {
  supabase: SupabaseClient;
  message: string;
  conversationId?: string | null;
  allowed?: ReadonlySet<ToolName>;
  gateway?: GatewayOptions;
  now?: () => Date;
  /** Owner settings; the call route reads them so a call speaks the configured voice. */
  settings?: ZenitsuSettings;
}): Promise<{ text: string; provider: string | null; dataAvailable: boolean; unavailable: string[] }> {
  const { loadRecentTurns } = await import("./history");
  const { loadMemories, memoryPromptBlock } = await import("./memory");

  const unavailable: string[] = [];

  let history: ConversationTurn[] = [];
  if (options.conversationId) {
    try {
      history = await loadRecentTurns(options.supabase, options.conversationId, HISTORY_TURN_LIMIT);
    } catch {
      // History failing must not fail the answer: the owner asked a question and the
      // recent transcript is a convenience, not the evidence.
      unavailable.push("recent conversation history");
    }
  }

  let memoryBlock = "";
  try {
    const memories = await loadMemories(options.supabase);
    memoryBlock = memoryPromptBlock(memories);
  } catch {
    unavailable.push("stored memories");
  }

  const result = await converse({
    supabase: options.supabase,
    message: options.message,
    history,
    memoryBlock,
    settings: options.settings,
    // Previously dropped here, so every call surface silently received all chat tools.
    allowed: options.allowed,
    gateway: options.gateway,
    now: options.now,
  });

  if (!result.ok) {
    return { text: result.message, provider: null, dataAvailable: false, unavailable };
  }

  const failedReads = result.toolResults.filter((entry) => !entry.data_available).map((entry) => entry.tool);
  return {
    text: result.reply,
    provider: result.provider ?? null,
    // "Data available" must mean business figures were actually read this turn.
    //
    // This used to be `failedReads.length === 0`, which is true when *no tool ran at all* —
    // so a turn that quoted nothing but invention was labelled "Live data". It now requires
    // a business tool to have succeeded.
    dataAvailable:
      failedReads.length === 0 &&
      result.toolResults.some((entry) => BUSINESS_TOOLS.has(entry.tool as ToolName) && entry.data_available),
    unavailable: [...unavailable, ...failedReads],
  };
}
