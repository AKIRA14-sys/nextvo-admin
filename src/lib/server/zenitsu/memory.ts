import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Zenitsu's memory.
 *
 * What this is for: the owner should not have to restate that they price in naira, that
 * a particular supplier is slow, or that a decision was already made last week.
 *
 * What this is deliberately NOT: a store of facts the model inferred. Requirement 1.3 is
 * explicit that AI guesses must never become permanent business facts, so the kinds are
 * limited to things a human stated or decided, every row records the message it came
 * from, and nothing is inserted automatically from model output.
 *
 * The consequence, stated plainly: memories are written when the owner says so ("remember
 * that...") or from the history UI. Zenitsu does not silently accumulate beliefs about the
 * business. That is a smaller feature and a much safer one.
 */

export const MEMORY_KINDS = ["preference", "decision", "pending_task", "business_note"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_KIND_LABELS: Record<MemoryKind, string> = {
  preference: "Preference",
  decision: "Decision",
  pending_task: "Unfinished task",
  business_note: "Business note",
};

export type Memory = {
  id: string;
  kind: MemoryKind;
  content: string;
  confidence: number;
  source_conversation_id: string | null;
  created_at: string;
};

/** How many memories are injected into a prompt. Older ones stay listed in the UI. */
export const MEMORY_INJECTION_LIMIT = 12;

export type RememberInput = {
  adminId: string;
  kind: MemoryKind;
  content: string;
  conversationId?: string | null;
  messageId?: number | null;
  /** Defaults below 1.0: a stated preference is evidence, not certainty. */
  confidence?: number;
};

/**
 * Records a memory.
 *
 * Validation happens here as well as in the database, so a bad value fails with a
 * readable message rather than a constraint name.
 */
export async function remember(supabase: SupabaseClient, input: RememberInput): Promise<Memory> {
  const content = input.content.replace(/\s+/g, " ").trim();
  if (content.length < 3) throw new Error("A memory needs at least a few words.");
  if (content.length > 500) throw new Error("A memory cannot be longer than 500 characters.");

  const { data, error } = await supabase
    .from("nextvo_zenitsu_memories")
    .insert({
      admin_id: input.adminId,
      kind: input.kind,
      content,
      confidence: clamp01(input.confidence ?? 0.7),
      source_conversation_id: input.conversationId ?? null,
      source_message_id: input.messageId ?? null,
    })
    .select("id,kind,content,confidence,source_conversation_id,created_at")
    .single();

  if (error) {
    if (/does not exist|not find the table/i.test(error.message)) {
      throw new Error("Memory is not set up yet. Apply 20261207090000_nextvo_zenitsu_history_memory.sql.");
    }
    throw new Error(error.message);
  }

  return data as Memory;
}

/**
 * Corrects a memory by superseding it.
 *
 * The old row is kept and pointed at its replacement, rather than edited or deleted, so
 * "what did I used to think, and when did that change" stays answerable. Only the new
 * content is retrievable afterwards.
 */
export async function supersedeMemory(
  supabase: SupabaseClient,
  adminId: string,
  memoryId: string,
  replacement: { kind: MemoryKind; content: string },
): Promise<Memory> {
  const next = await remember(supabase, {
    adminId,
    kind: replacement.kind,
    content: replacement.content,
    confidence: 0.8,
  });

  const { error } = await supabase
    .from("nextvo_zenitsu_memories")
    .update({ superseded_by: next.id, updated_at: new Date().toISOString() })
    .eq("id", memoryId)
    .eq("admin_id", adminId);

  if (error) throw new Error(`The replacement was saved but the original was not marked superseded: ${error.message}`);

  return next;
}

/**
 * Active memories for injection into a prompt, newest first.
 *
 * Deliberately not semantic search. With a few dozen memories an ambiguous similarity
 * ranking would surface the wrong preference more often than recency does, and injecting
 * a stale preference is worse than injecting none.
 */
export async function loadMemories(supabase: SupabaseClient, limit = MEMORY_INJECTION_LIMIT): Promise<Memory[]> {
  const { data, error } = await supabase
    .from("nextvo_zenitsu_memories")
    .select("id,kind,content,confidence,source_conversation_id,created_at")
    .is("superseded_by", null)
    .order("created_at", { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 50));

  if (error) {
    // Memory is an enhancement. A failure here must not block a conversation, but it
    // must be visible in the logs rather than looking like "no memories exist".
    console.warn(`[zenitsu] could not load memories: ${error.message}`);
    return [];
  }

  return (data ?? []) as Memory[];
}

/**
 * The prompt block describing what the owner has said before.
 *
 * The wording matters. It tells the model these are the owner's words, not verified
 * records, so a preference cannot be quoted back as a business figure.
 */
export function memoryPromptBlock(memories: Memory[]): string {
  if (memories.length === 0) return "";

  const lines = memories.map((memory) => `- [${MEMORY_KIND_LABELS[memory.kind]}] ${memory.content}`);

  return [
    "## What the owner has told you before",
    "These are the owner's own words, recorded earlier. Use them to avoid asking again and",
    "to stay consistent with earlier decisions.",
    "They are NOT verified business records: never present one as a figure, and if a",
    "memory contradicts current data, the current data wins and you should mention the",
    "discrepancy rather than silently following either.",
    "",
    ...lines,
  ].join("\n");
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.6;
  return Math.min(Math.max(value, 0), 1);
}
