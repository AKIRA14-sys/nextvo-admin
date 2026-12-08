import type { SupabaseClient } from "@supabase/supabase-js";
import type { ConversationTurn } from "./conversation";

/**
 * Reads a conversation back from the database.
 *
 * This is the file that fixes "Zenitsu forgets everything on reload". Previously the
 * history came from the browser: the page held it in React state and posted it with each
 * message, so a refresh started Zenitsu from nothing even though every message was
 * already in Postgres.
 *
 * Two rules shape the implementation:
 *
 * 1. The database is the only source of history. A client-supplied transcript is ignored,
 *    not merely discouraged — otherwise the browser could put words in the owner's mouth
 *    and the model would treat them as its own prior answers.
 *
 * 2. A turn that failed is stored but must not be replayed as context. A failed turn is
 *    saved with no provider, which is how this module tells the two apart; replaying a
 *    "I could not reach the server" line back into the prompt teaches the model to be
 *    unhelpful.
 */

/** How many prior turns are sent to the model. Older turns stay on disk and in the UI. */
export const CONTEXT_TURN_LIMIT = 8;

export type StoredMessage = {
  id: number;
  role: "user" | "assistant";
  content: string;
  provider: string | null;
  model: string | null;
  created_at: string;
};

export type ConversationSummary = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  message_count: number;
  archived_at: string | null;
  snippet: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/**
 * The most recent turns of a conversation, oldest first.
 *
 * Fetched newest-first (the cheap direction, since the index is on created_at desc) and
 * reversed here, so the caller always receives chronological order.
 */
export async function loadRecentTurns(
  supabase: SupabaseClient,
  conversationId: string,
  limit = CONTEXT_TURN_LIMIT,
): Promise<ConversationTurn[]> {
  if (!isUuid(conversationId)) return [];

  const { data, error } = await supabase
    .from("nextvo_zenitsu_messages")
    .select("id,role,content,provider,created_at")
    .eq("conversation_id", conversationId)
    .order("id", { ascending: false })
    .limit(Math.max(limit, 1));

  if (error) {
    // An unreadable history must not silently become an empty one. The caller decides
    // whether to proceed; returning [] would make a failed read look like a new chat.
    throw new Error(`Could not read conversation history: ${error.message}`);
  }

  const rows = (data ?? []) as StoredMessage[];

  return (
    rows
      // A failed assistant turn has no provider. Keep it on screen, never in the prompt.
      .filter((row) => row.role === "user" || Boolean(row.provider))
      .slice(0, limit)
      .reverse()
      .map((row) => ({ role: row.role, content: row.content }))
  );
}

export type ConversationPage = {
  conversation: { id: string; title: string; archived_at: string | null; message_count: number } | null;
  messages: StoredMessage[];
  /** True when older messages exist before the oldest one returned. */
  has_more: boolean;
};

/**
 * One page of messages for the history UI.
 *
 * Paged backwards by id because ids are monotonic: `before` is the oldest id already on
 * screen. This keeps a 500-message conversation to a constant-size query instead of
 * loading everything each time the panel opens.
 */
export async function loadConversationPage(
  supabase: SupabaseClient,
  conversationId: string,
  options: { limit?: number; before?: number } = {},
): Promise<ConversationPage> {
  const none: ConversationPage = { conversation: null, messages: [], has_more: false };
  if (!isUuid(conversationId)) return none;

  const limit = Math.min(Math.max(options.limit ?? 40, 1), 200);

  // The RPC checks ownership as well as admin rights, so this call cannot read another
  // admin's conversation even if the id is guessed.
  const { data, error } = await supabase.rpc("nextvo_zenitsu_get_messages", {
    p_conversation_id: conversationId,
    p_limit: limit + 1,
    p_before_id: options.before ?? null,
  });

  if (error) {
    if (/does not exist/i.test(error.message)) return none;
    throw new Error(error.message);
  }

  const rows = (data ?? []) as StoredMessage[];
  const has_more = rows.length > limit;
  const page = has_more ? rows.slice(0, limit) : rows;

  const { data: meta } = await supabase
    .from("nextvo_zenitsu_conversations")
    .select("id,title,archived_at,message_count")
    .eq("id", conversationId)
    .maybeSingle();

  return {
    conversation: (meta as ConversationPage["conversation"]) ?? null,
    // Newest-first from the RPC; the UI renders oldest-first.
    messages: page.reverse(),
    has_more,
  };
}

/** Newest-first list for the sidebar, optionally filtered by search or archive state. */
export async function listConversations(
  supabase: SupabaseClient,
  options: { archived?: boolean; search?: string | null; limit?: number; offset?: number } = {},
): Promise<ConversationSummary[]> {
  const { data, error } = await supabase.rpc("nextvo_zenitsu_list_conversations", {
    p_archived: options.archived ?? false,
    p_search: options.search?.trim() || null,
    p_limit: Math.min(Math.max(options.limit ?? 30, 1), 100),
    p_offset: Math.max(options.offset ?? 0, 0),
  });

  if (error) {
    // A missing function means the migration has not been applied. Distinguish it from a
    // transient failure so the UI can say something useful.
    if (/does not exist|not find the function/i.test(error.message)) {
      throw new Error("Zenitsu storage is not set up. Apply 20261207090000_nextvo_zenitsu_history_memory.sql.");
    }
    throw new Error(error.message);
  }

  return (data ?? []) as ConversationSummary[];
}

/**
 * A short, stable title for a new conversation.
 *
 * Derived from the first message rather than generated by a model: a title is a label,
 * and spending a provider call (and a daily budget unit) to produce one would be waste
 * for something the owner can rename anyway.
 */
export function deriveTitle(firstMessage: string): string {
  const cleaned = firstMessage.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 70) return cleaned || "New conversation";
  // Cut on a word boundary where possible, so titles do not end mid-word.
  const cut = cleaned.slice(0, 70);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}
