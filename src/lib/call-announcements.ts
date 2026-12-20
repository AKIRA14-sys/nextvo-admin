/**
 * Live-call presence: mid-turn tool announcements and the silence nudge.
 *
 * Pure and shared by both call surfaces (the call page and the chat console) so the
 * two screens cannot drift apart on what Zenitsu says or how long silence lasts.
 * Nothing here talks to the network — the surfaces speak these lines through their
 * existing speak paths, which already handle TTS failure honestly.
 */

/**
 * What Zenitsu says while a tool is actually running. Keys are tool names as the
 * engine reports them; the phrase is deliberately short because it is spoken over
 * work that is still in progress — a paragraph the owner has to sit through before
 * the answer would defeat the point.
 */
const TOOL_PHRASES: Record<string, string> = {
  revenue_summary: "reviewing your revenue",
  order_status_breakdown: "checking your orders",
  customer_registrations: "checking recent customers",
  low_stock_products: "checking stock levels",
  top_products: "reviewing your best sellers",
  orders_needing_attention: "checking orders that need attention",
  catalog_summary: "checking your catalogue",
  list_catalog_products: "checking your catalogue",
  get_current_datetime: "checking the time",
  get_supplier_product_details: "checking supplier details",
  get_product_import_reviews: "checking the import review queue",
  get_crawler_status: "checking the crawler",
  get_approval_requests: "checking your approvals",
  request_approval: "preparing a request for your approval",
  end_current_call: "ending the call",
  search_web_products: "searching the web",
  discover_supplier_products: "looking up suppliers",
  crawl_ebizan_products: "checking Ebizan",
  match_researched_products: "matching researched products",
  preorder_products_at_threshold: "checking pre-order thresholds",
  preorder_fulfilment_overview: "checking pre-order fulfilment",
  preorder_product_performance: "reviewing pre-order performance",
  preorder_tracking_lookup: "looking up tracking details",
};

/**
 * The line spoken when a tool round starts, or null when there is nothing to say.
 *
 * The first recognised tool names the announcement; an unrecognised tool still gets
 * an honest generic line rather than silence — something IS running, and the owner
 * asked to be told. "sir" comes from the same address rule as every other surface.
 */
export function announcementForTools(tools: readonly string[]): string | null {
  if (tools.length === 0) return null;
  const phrase = tools.map((tool) => TOOL_PHRASES[tool]).find((entry): entry is string => Boolean(entry));
  return phrase ? `One moment, sir — ${phrase}.` : "One moment, sir — let me look into that.";
}

/** Silence before Zenitsu checks whether the owner is still there. */
export const SILENCE_NUDGE_MS = 10_000;
/** Silence after the nudge before the call ends itself. */
export const SILENCE_END_MS = 10_000;

export const ARE_YOU_THERE = "Are you there, sir?";
export const SILENCE_END_MESSAGE = "You did not respond, so Zenitsu ended the call.";

export type SilenceInput = {
  /** The call is live and nobody is mid-turn. */
  live: boolean;
  /** Zenitsu is generating an answer. */
  thinking: boolean;
  /** Zenitsu is speaking (or a queued line is about to). */
  speaking: boolean;
  /** The owner is mid-utterance or mid-typing. */
  active: boolean;
  /** The microphone is muted — silence is the owner's choice, not absence. */
  muted: boolean;
  /** The nudge has already been said for this stretch of silence. */
  nudged: boolean;
  /** Milliseconds since the last activity (owner speech or Zenitsu speech ending). */
  silenceMs: number;
};

export type SilenceAction = { kind: "wait" } | { kind: "nudge" } | { kind: "end" };

/**
 * One tick of the silence detector. Every input is a fact the surface already tracks;
 * this decides only what — if anything — to do about it. A muted microphone, an
 * in-flight turn, interim speech or Zenitsu's own voice all freeze the clock, so the
 * countdown measures genuine absence rather than the call being a call.
 */
export function silenceAction(input: SilenceInput): SilenceAction {
  if (!input.live || input.thinking || input.speaking || input.active || input.muted) return { kind: "wait" };
  const threshold = input.nudged ? SILENCE_END_MS : SILENCE_NUDGE_MS;
  if (input.silenceMs < threshold) return { kind: "wait" };
  return input.nudged ? { kind: "end" } : { kind: "nudge" };
}
