import type { SupabaseClient } from "@supabase/supabase-js";
import { generate, generateStream, type GatewayOptions } from "../ai/gateway";
import type { AiMessage } from "../ai/types";
import { ZENITSU_CHAT_TASK, ZENITSU_SYSTEM_PROMPT } from "./agent";
import { addressRule, DEFAULT_ZENITSU_SETTINGS, instructionsBlock, type ZenitsuSettings } from "@/lib/zenitsu-settings";
import { describeTools, runTool, TOOL_DEFINITIONS, type ToolCall, type ToolName, type ToolResult } from "./tools";
import { clockPromptBlock } from "./clock";
import { knowledgePromptBlock } from "./knowledge";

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
 * Every tool that reads a record — business figures and supplier records alike.
 *
 * This is what `dataAvailable` means: a successful read the reply can cite with its
 * `read_at` freshness. Derived from the definitions so a new read tool is counted the
 * moment it exists, instead of being added to a hand-kept list and forgotten.
 *
 * Prepare tools are excluded — `request_approval`, `prepare_product_import` and
 * `end_current_call` change state rather than read it, so a turn whose only tool asked
 * for approval is not reported as having data behind it (the existing test that pins
 * this is the reason the set is built this way).
 */
const READ_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>(
  TOOL_DEFINITIONS.filter((tool) => tool.kind === "read").map((tool) => tool.name),
);

/**
 * Words that mean "this is about the shop's numbers".
 *
 * Deliberately conservative: it is only consulted when the model answered *without*
 * calling any tool. A false positive costs one honest "I could not read the figures"
 * instead of an invented revenue figure, which is the right way round. Greetings,
 * writing help and questions about Zenitsu itself do not match.
 *
 * Supplier, import-review and crawler questions are included for the same reason as
 * revenue: answered from nothing, they get invented supplier prices and stock levels.
 */
const BUSINESS_QUESTION =
  /\b(revenue|sales?|sold|orders?|earn(?:ed|ings)?|made|make|profit|income|turnover|money|paid|payments?|customers?|products?|catalogue|catalog|inventory|stock|supplier\w*|import reviews?|crawler|how (?:much|many)|total|report|figures?|numbers?|dashboard|today|yesterday|week|month|year|best.?sell\w*|top.?sell\w*|trend|compare|performance)\b/i;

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
/**
 * The question → required-evidence mapping, filtered to the surface's own tools.
 *
 * A successful call to an unrelated tool must never validate a number it did not
 * produce, so the rules are stated per figure and rebuilt for each surface: chat gets
 * the full map, a call gets only the tools that run on a call. This is server-side
 * prompt assembly — an interface cannot drop the block by not asking for it.
 */
export function evidenceProtocol(allowed: ReadonlySet<ToolName>): string {
  const mapping: Array<[ToolName, string]> = [
    ["catalog_summary", "How many products exist (counts) → catalog_summary."],
    ["list_catalog_products", "Product names, prices, stock, 'which products', listing pages → list_catalog_products."],
    ["low_stock_products", "Which products are low/out of stock → low_stock_products."],
    ["revenue_summary", "Revenue, sales totals, money figures → revenue_summary."],
    ["order_status_breakdown", "Order counts by status, 'how many orders' → order_status_breakdown."],
    ["customer_registrations", "Customer counts and registrations → customer_registrations."],
    ["top_products", "Best sellers / top products → top_products."],
    ["orders_needing_attention", "Orders needing attention → orders_needing_attention."],
    [
      "get_current_datetime",
      "Any date, time, weekday, morning/afternoon/evening, tomorrow/yesterday question → get_current_datetime.",
    ],
    ["get_product_import_reviews", "Pending imports / import queue → get_product_import_reviews."],
    ["request_approval", "Raise a request that needs owner approval → request_approval."],
    ["get_approval_requests", "Pending approvals → get_approval_requests."],
    ["search_web_products", "External product research (NOT NEXTVO stock) → search_web_products."],
    ["research_product_market", "Market research (NOT NEXTVO stock) → research_product_market."],
    ["discover_supplier_products", "Supplier discoveries (NOT NEXTVO products) → discover_supplier_products."],
    ["crawl_ebizan_products", "Ebizan crawl results (NOT NEXTVO products) → crawl_ebizan_products."],
    ["search_international_suppliers", "International suppliers → search_international_suppliers."],
    ["compare_supplier_prices", "Supplier price comparison (supplier data only) → compare_supplier_prices."],
    ["get_supplier_product_details", "Supplier product details (supplier data only) → get_supplier_product_details."],
    ["prepare_product_import", "Prepare an import for approval → prepare_product_import."],
    [
      "preorder_fulfilment_overview",
      "Pre-order status counts / awaiting supplier / in transit / delayed / arrived → preorder_fulfilment_overview.",
    ],
    [
      "preorder_products_at_threshold",
      "Products at or approaching the pre-order threshold → preorder_products_at_threshold.",
    ],
    [
      "preorder_product_performance",
      "Most pre-order products / pre-order estimated profit → preorder_product_performance.",
    ],
    [
      "preorder_tracking_lookup",
      "Tracking number for an order / delivery status of an order → preorder_tracking_lookup.",
    ],
  ];
  const lines = mapping.filter(([name]) => allowed.has(name)).map(([, line]) => `- ${line}`);
  return [
    "Evidence rules — every figure you state:",
    ...lines,
    "- A number is usable only if a tool in THIS reply produced it. A successful call to an unrelated tool validates nothing.",
    "- If the tool for a figure failed or was not called, say you could not read it. Never present a failed query as a success, never turn unavailable data into zero, and never fill a gap from memory or an earlier conversation.",
    "- An empty result is genuinely zero rows: say zero and name the tool that read it.",
    "- Supplier discoveries, crawled offers and import-review items are not NEXTVO products: never add them to catalogue counts or present them as in stock, and never mix supplier prices or supplier stock with store figures.",
    "- When a list is paginated, say so and offer the next page instead of implying the page was everything.",
  ].join("\n");
}

export const CHAT_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "revenue_summary",
  "order_status_breakdown",
  "customer_registrations",
  "low_stock_products",
  "top_products",
  "orders_needing_attention",
  "catalog_summary",
  "list_catalog_products",
  "get_current_datetime",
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
  "preorder_fulfilment_overview",
  "preorder_products_at_threshold",
  "preorder_product_performance",
  "preorder_tracking_lookup",
]);

/**
 * What a voice call may ask for — a deliberate, smaller set than chat.
 *
 * The call is for the owner talking to ZENITSU in real time: business figures, store
 * inventory and catalogue, the supplier and import records those figures are grounded
 * in, approval requests (raise and read — never decide), and the way to hang up. Web
 * search, crawling, discovery and comparison are deliberately absent: they are slow,
 * network-bound and unnecessary for a spoken answer, and enabling every chat capability
 * on the call screen is exactly the surface creep this set exists to prevent.
 *
 * The chat interface passes CHAT_TOOLS instead; both are enforced the same way —
 * server-side, in `parseToolCalls` and again in `runTool` — so any future interface
 * must pick a set rather than inherit everything.
 */
export const CALL_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  "revenue_summary",
  "order_status_breakdown",
  "customer_registrations",
  "low_stock_products",
  "top_products",
  "orders_needing_attention",
  "catalog_summary",
  "list_catalog_products",
  "get_current_datetime",
  "get_supplier_product_details",
  "get_product_import_reviews",
  "get_crawler_status",
  "request_approval",
  "get_approval_requests",
  "end_current_call",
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
      /** Whether the fallback chain had to answer instead of the first choice. */
      fallbackUsed?: boolean;
      /** The owner's saved preference for this turn, and whether it actually ran. */
      requested?: { provider: string; id: string; used: boolean; reason?: string };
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
 * One tool request as the model wrote it, judged against the surface's permissions.
 *
 * `permitted` is the security decision, made before anything runs: false for a tool
 * this surface does not offer (even when the tool exists) and false for a name that is
 * not a tool at all. A refused request is still returned so the loop can answer the
 * model with "nothing ran" instead of leaving it to assume success.
 */
export type ParsedToolRequest = {
  name: string;
  args?: Record<string, unknown>;
  permitted: boolean;
  /** Why it was refused: the surface withholds it, or it is not a known tool. */
  refusal?: "not_offered" | "unknown";
};

/** Existence and permission, decided together — the gate every request passes through. */
function judgeToolRequest(
  name: string,
  args: Record<string, unknown> | undefined,
  allowed: ReadonlySet<ToolName>,
): ParsedToolRequest {
  if (!TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
    return { name, args, permitted: false, refusal: "unknown" };
  }
  if (!allowed.has(name as ToolName)) {
    return { name, args, permitted: false, refusal: "not_offered" };
  }
  return { name, args, permitted: true };
}

/**
 * Parses *all* the tool calls a single reply asks for, each judged against `allowed`.
 *
 * The protocol has always been one call per reply, but independent calls (a catalogue
 * lookup beside a stock lookup) cost a full model round each when serialised. A reply
 * may therefore ask for several, as `{"tools":[...]}`; anything else is treated as the
 * single-call form. The order of the returned array is the order the model wrote, and
 * results are reported back in that same order.
 *
 * This used to validate only "does the tool exist", never "may this surface run it", so
 * a model could gain a capability purely by returning the right JSON. Permission is
 * now decided here, server-side, before execution — `runTool` re-checks the same set as
 * defence in depth, so no path executes a tool the surface withheld.
 */
export function parseToolCalls(text: string, allowed: ReadonlySet<ToolName>): ParsedToolRequest[] {
  const candidate = extractFirstJsonObject(text);
  if (!candidate) return [];
  const record = candidate as Record<string, unknown>;
  const list = record.tools ?? record.tool_calls ?? (Array.isArray(candidate) ? candidate : null);
  if (Array.isArray(list)) {
    const requests: ParsedToolRequest[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const inner = entry as Record<string, unknown>;
      const name = inner.tool ?? inner.name;
      if (typeof name !== "string") continue;
      const argsRaw = inner.args ?? inner.arguments;
      const args =
        argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw)
          ? (argsRaw as Record<string, unknown>)
          : undefined;
      requests.push(judgeToolRequest(name, args, allowed));
    }
    return requests;
  }

  const single = parseToolCall(text);
  if (single) return [judgeToolRequest(single.name, single.args, allowed)];

  // A request for a tool that does not exist: `parseToolCall` treats it as prose, which
  // would leave the model free to claim the tool ran. Recognise the shape anyway so the
  // loop can refuse it explicitly. A JSON object without a `tool` key is still prose —
  // `{"answer": ...}` must stay a final answer, not become a phantom refusal.
  const nested = (record.tool_call ?? record.toolCall ?? null) as Record<string, unknown> | null;
  const nestedName = nested ? (nested.tool ?? nested.name) : null;
  const intentName = typeof record.tool === "string" ? record.tool : typeof nestedName === "string" ? nestedName : null;
  if (intentName !== null) return [judgeToolRequest(intentName, undefined, allowed)];
  return [];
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
  /**
   * The voice-call session this turn is running inside, supplied by the authenticated
   * turn route. `end_current_call` ends exactly this session and no other; absent on
   * every chat surface, where the tool is not offered at all.
   */
  callSessionId?: string;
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
  calls: Array<{ name: string; args?: Record<string, unknown> }>,
  context: { supabase: SupabaseClient; now?: () => Date; allowed?: ReadonlySet<ToolName>; callSessionId?: string },
): Promise<ToolResult[]> {
  const results = new Array<ToolResult>(calls.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(calls.length, MAX_PARALLEL_TOOLS) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= calls.length) return;
      // `runTool` re-checks `allowed` before touching the database, so a request the
      // surface refused comes back as a refusal result and never executes.
      results[index] = await runTool({ name: calls[index].name as ToolName, args: calls[index].args }, context);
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
    outcome.refused
      ? "This tool is not available on this interface, so it did NOT run. Nothing happened. Use an offered tool or tell the owner the capability is unavailable here — never claim the tool ran."
      : outcome.data_available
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
  const systemParts = [ZENITSU_SYSTEM_PROMPT, toolProtocol(allowed), evidenceProtocol(allowed)];

  // The live clock, rebuilt from a fresh server timestamp on EVERY turn — before the
  // address rule and instructions so no later block can talk the model out of it.
  systemParts.push(clockPromptBlock(now()));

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

  // Owner-approved knowledge and Teach-Zenitsu examples, retrieved read-only for
  // THIS message (approved rows only, capped and truncated). Failure degrades to
  // nothing — a knowledge read never fails the turn.
  const knowledgeBlock = await knowledgePromptBlock(options.supabase, options.message);
  if (knowledgeBlock) systemParts.push(knowledgeBlock);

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
      // Owner's panel preference (merged in by loadZenitsuSettings). The gateway only
      // honours it when the model is eligible; otherwise the free chain runs as before.
      forceModel: settings.modelChoice ?? undefined,
      strictModel: settings.modelStrict,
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
    // in the order the model wrote them. Each request is judged against this surface's
    // `allowed` set before anything executes — see `parseToolCalls`.
    const calls = parseToolCalls(result.text, allowed);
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
        fallbackUsed: result.fallbackUsed,
        requested: result.requested,
      };
    }

    // Record the model's request so the transcript stays coherent for the next round.
    messages.push({ role: "assistant", content: result.text });

    // Independent calls run concurrently; results are appended in the model's order so
    // "the second result" always means the second call the model made. `allowed` and
    // `callSessionId` travel with the context: the first is the permission gate inside
    // `runTool`, the second lets `end_current_call` reach only the session this turn is
    // running in — never one the model names.
    const outcomes = await runToolsParallel(calls, {
      supabase: options.supabase,
      now,
      allowed,
      callSessionId: options.callSessionId,
    });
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
  /** Active call session for this turn; lets `end_current_call` end only this call. */
  callSessionId?: string;
  gateway?: GatewayOptions;
  now?: () => Date;
  /** Owner settings; the call route reads them so a call speaks the configured voice. */
  settings?: ZenitsuSettings;
  /**
   * Fires once per round that is a tool call, with the tool names — the same hook
   * chat streams as its `tool` event. The call route uses it to let the screen
   * announce real work while it is still running, instead of after it finishes.
   */
  onToolRound?: (toolNames: string[]) => void;
  /**
   * Real model-generated text deltas, forwarded from `converse`. Provisional: a round
   * that resolves to tools must have its deltas discarded by the consumer (the
   * streaming call pipeline holds them back itself; see call-stream.ts).
   */
  onDelta?: (delta: string) => void;
}): Promise<{
  text: string;
  provider: string | null;
  model?: string;
  fallbackUsed?: boolean;
  requested?: { provider: string; id: string; used: boolean; reason?: string };
  dataAvailable: boolean;
  unavailable: string[];
  /** Every tool result of the turn, in the model's order — refusals included. */
  toolResults: ToolResult[];
}> {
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
    callSessionId: options.callSessionId,
    gateway: options.gateway,
    now: options.now,
    onToolRound: options.onToolRound,
    onDelta: options.onDelta,
  });

  if (!result.ok) {
    return { text: result.message, provider: null, dataAvailable: false, unavailable, toolResults: [] };
  }

  const failedReads = result.toolResults.filter((entry) => !entry.data_available).map((entry) => entry.tool);
  // Read tools are what "data available" means: business figures *and* supplier records
  // (listings, crawler state, research) are real database reads the reply can cite with a
  // freshness timestamp. Refused tools report `data_available: false` like any failure, so
  // a withheld capability never counts as data — and neither does a turn where no tool ran
  // or the only tool was an approval request, which the existing tests pin.
  return {
    text: result.reply,
    provider: result.provider ?? null,
    model: result.model,
    fallbackUsed: result.fallbackUsed,
    requested: result.requested,
    dataAvailable:
      failedReads.length === 0 &&
      result.toolResults.some(
        (entry) => entry.data_available && !entry.refused && READ_TOOLS.has(entry.tool as ToolName),
      ),
    unavailable: [...unavailable, ...failedReads],
    toolResults: result.toolResults,
  };
}
