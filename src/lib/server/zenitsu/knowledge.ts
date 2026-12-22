/**
 * Knowledge Base, Teach-Zenitsu examples, and their approval workflow.
 *
 * Design constraints from the brief, expressed in code:
 *  - Only `approved` entries ever reach a prompt. Draft, pending and archived rows
 *    are loaded by the admin UI, never by the model — `loadApprovedKnowledge` and
 *    `loadApprovedExamples` are the only retrieval paths and they filter on status
 *    in SQL *and* defensively in the renderer.
 *  - Retrieval is structured: token ILIKE matching over approved rows (this schema
 *    has no vector extension — checked — so no embedding dependency is added), capped
 *    and truncated before it reaches the prompt. Nothing is dumped wholesale.
 *  - Every mutation records a revision (knowledge) or a version (instructions) and
 *    an audit row through `auditKnowledge`, so changes are attributable.
 *  - Ordinary customer messages cannot reach any write here: the conversation code
 *    imports only the read-only retrieval functions.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export const KNOWLEDGE_CATEGORIES = [
  "business_info",
  "policies",
  "delivery",
  "supplier_procedures",
  "product_management",
  "customer_service",
  "returns",
  "owner_preferences",
  "ai_instructions",
  "workflows",
] as const;
export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];

export const KNOWLEDGE_STATUSES = ["draft", "pending_approval", "approved", "archived"] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

/** The approval workflow. Anything not listed here is refused. */
const TRANSITIONS: Record<KnowledgeStatus, readonly KnowledgeStatus[]> = {
  draft: ["pending_approval", "archived"],
  pending_approval: ["approved", "draft"],
  approved: ["archived", "pending_approval"],
  archived: ["draft"],
};

export function canTransition(from: KnowledgeStatus, to: KnowledgeStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export type KnowledgeRow = {
  id: string;
  category: KnowledgeCategory;
  title: string;
  content: string;
  status: KnowledgeStatus;
  created_at: string;
  updated_at: string;
};

export type TeachExampleRow = {
  id: string;
  question: string;
  preferred_answer: string;
  explanation: string;
  category: KnowledgeCategory;
  status: KnowledgeStatus;
  created_at: string;
  updated_at: string;
};

export type KnowledgeAuditDetail = Record<string, unknown>;

/**
 * One audit helper for knowledge and instruction operations — same table and shape
 * the model-switch audit already uses (`nextvo_zenitsu_audit`), so there is a single
 * history of sensitive changes rather than several parallel ones.
 */
export async function auditKnowledge(
  supabase: SupabaseClient,
  userId: string,
  operation: string,
  targetTable: string,
  outcome: "succeeded" | "failed",
  detail: KnowledgeAuditDetail,
  targetId?: string,
): Promise<string | null> {
  const { error } = await supabase.from("nextvo_zenitsu_audit").insert({
    actor_id: userId,
    actor_kind: "owner",
    operation,
    target_table: targetTable,
    target_id: targetId ?? null,
    outcome,
    // JSON of titles, statuses and ids only — never a key, never env.
    detail: JSON.stringify(detail).slice(0, 4000),
  });
  return error ? error.message : null;
}

// ---------------------------------------------------------------------------
// Admin CRUD (UI paths)
// ---------------------------------------------------------------------------

export type ListFilters = {
  q?: string;
  status?: KnowledgeStatus;
  category?: KnowledgeCategory;
  limit?: number;
};

export async function listKnowledge(supabase: SupabaseClient, filters: ListFilters = {}): Promise<KnowledgeRow[]> {
  // Safety default: an unfiltered list shows approved entries only — drafts and
  // pending items require an explicit status filter from the admin UI.
  let query = supabase
    .from("nextvo_zenitsu_knowledge")
    .select("id,category,title,content,status,created_at,updated_at");
  if (filters.status) query = query.eq("status", filters.status);
  else query = query.eq("status", "approved");
  if (filters.category) query = query.eq("category", filters.category);
  if (filters.q?.trim()) {
    const term = filters.q
      .trim()
      .replace(/[%_,()]/g, " ")
      .replace(/\s+/g, " ")
      .slice(0, 100);
    if (term) query = query.or(`title.ilike.%${term}%,content.ilike.%${term}%`);
  }
  const { data, error } = await query
    .order("updated_at", { ascending: false })
    .limit(Math.min(Math.max(filters.limit ?? 100, 1), 500));
  if (error) throw new Error(error.message);
  return (data ?? []) as KnowledgeRow[];
}

export async function listTeachExamples(
  supabase: SupabaseClient,
  filters: ListFilters = {},
): Promise<TeachExampleRow[]> {
  let query = supabase
    .from("nextvo_zenitsu_teach_examples")
    .select("id,question,preferred_answer,explanation,category,status,created_at,updated_at")
    .order("updated_at", { ascending: false })
    .limit(Math.min(Math.max(filters.limit ?? 100, 1), 500));
  if (filters.status) query = query.eq("status", filters.status);
  if (filters.category) query = query.eq("category", filters.category);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []) as TeachExampleRow[];
}

function isCategory(value: unknown): value is KnowledgeCategory {
  return typeof value === "string" && (KNOWLEDGE_CATEGORIES as readonly string[]).includes(value);
}

export type ValidationResult = { ok: true } | { ok: false; reason: string };

export function validateKnowledgeInput(input: {
  category?: unknown;
  title?: unknown;
  content?: unknown;
}): ValidationResult {
  if (!isCategory(input.category))
    return { ok: false, reason: `category must be one of: ${KNOWLEDGE_CATEGORIES.join(", ")}.` };
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const content = typeof input.content === "string" ? input.content.trim() : "";
  if (title.length < 1 || title.length > 200) return { ok: false, reason: "title must be 1-200 characters." };
  if (content.length < 1 || content.length > 4000) return { ok: false, reason: "content must be 1-4000 characters." };
  return { ok: true };
}

/** Creates a draft (or an already-approved entry when the owner approves at create time). */
export async function createKnowledge(
  supabase: SupabaseClient,
  userId: string,
  input: { category: KnowledgeCategory; title: string; content: string; status?: KnowledgeStatus },
): Promise<KnowledgeRow> {
  const status: KnowledgeStatus = input.status === "approved" ? "approved" : "draft";
  const { data, error } = await supabase
    .from("nextvo_zenitsu_knowledge")
    .insert({
      category: input.category,
      title: input.title.trim(),
      content: input.content.trim(),
      status,
      created_by: userId,
      updated_by: userId,
    })
    .select("id,category,title,content,status,created_at,updated_at")
    .single();
  if (error) throw new Error(error.message);
  const row = data as KnowledgeRow;
  await supabase.from("nextvo_zenitsu_knowledge_revisions").insert({
    knowledge_id: row.id,
    title: row.title,
    content: row.content,
    status: row.status,
    edited_by: userId,
  });
  return row;
}

export async function updateKnowledge(
  supabase: SupabaseClient,
  userId: string,
  id: string,
  patch: { category?: KnowledgeCategory; title?: string; content?: string },
): Promise<KnowledgeRow> {
  const updates: Record<string, unknown> = { updated_by: userId, updated_at: new Date().toISOString() };
  if (patch.category !== undefined) updates.category = patch.category;
  if (patch.title !== undefined) updates.title = patch.title.trim();
  if (patch.content !== undefined) updates.content = patch.content.trim();
  const { data, error } = await supabase
    .from("nextvo_zenitsu_knowledge")
    .update(updates)
    .eq("id", id)
    .select("id,category,title,content,status,created_at,updated_at")
    .single();
  if (error) throw new Error(error.message);
  const row = data as KnowledgeRow;
  await supabase.from("nextvo_zenitsu_knowledge_revisions").insert({
    knowledge_id: row.id,
    title: row.title,
    content: row.content,
    status: row.status,
    edited_by: userId,
  });
  return row;
}

export async function transitionKnowledge(
  supabase: SupabaseClient,
  userId: string,
  id: string,
  to: KnowledgeStatus,
): Promise<KnowledgeRow> {
  const { data: current, error: readError } = await supabase
    .from("nextvo_zenitsu_knowledge")
    .select("id,status")
    .eq("id", id)
    .maybeSingle();
  if (readError) throw new Error(readError.message);
  if (!current) throw new Error("That knowledge entry does not exist.");
  const from = (current as { status: KnowledgeStatus }).status;
  if (!canTransition(from, to)) {
    throw new Error(`Cannot move a ${from} entry to ${to}. Allowed from here: ${TRANSITIONS[from].join(", ")}.`);
  }
  const { data, error } = await supabase
    .from("nextvo_zenitsu_knowledge")
    .update({ status: to, updated_by: userId, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("id,category,title,content,status,created_at,updated_at")
    .single();
  if (error) throw new Error(error.message);
  return data as KnowledgeRow;
}

// ---------------------------------------------------------------------------
// Revisions (read-only visibility) and retrieval preview (read-only, no model)
// ---------------------------------------------------------------------------

export type KnowledgeRevision = {
  id: string;
  title: string;
  content: string;
  status: KnowledgeStatus;
  edited_by: string | null;
  edited_at: string;
};

/**
 * The revision history of one entry, newest first. Read-only: this never writes,
 * never transitions, and never returns anything the caller could mistake for a
 * live edit — the viewer shows what happened, the update path is the only writer.
 */
export async function listKnowledgeRevisions(
  supabase: SupabaseClient,
  knowledgeId: string,
  limit = 30,
): Promise<KnowledgeRevision[]> {
  const { data, error } = await supabase
    .from("nextvo_zenitsu_knowledge_revisions")
    .select("id,title,content,status,edited_by,edited_at")
    .eq("knowledge_id", knowledgeId)
    .order("edited_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as KnowledgeRevision[];
}

export type RevisionSummary = {
  /** The title differs from the previous revision (false for the first revision). */
  titleChanged: boolean;
  /** The content differs from the previous revision. */
  contentChanged: boolean;
  /** The status differs from the previous revision. */
  statusChanged: boolean;
  fromStatus: KnowledgeStatus | null;
  fromContentChars: number | null;
  toContentChars: number;
};

/**
 * Pure one-line diff between a revision and the one before it, for the viewer's
 * "what changed" summary. Exact string comparison — no approximation, no invention:
 * when there is no previous revision the flags are false and from* are null.
 */
export function summarizeRevision(
  revision: Pick<KnowledgeRevision, "title" | "content" | "status">,
  previous: Pick<KnowledgeRevision, "title" | "content" | "status"> | null,
): RevisionSummary {
  if (!previous) {
    return {
      titleChanged: false,
      contentChanged: false,
      statusChanged: false,
      fromStatus: null,
      fromContentChars: null,
      toContentChars: revision.content.length,
    };
  }
  return {
    titleChanged: previous.title !== revision.title,
    contentChanged: previous.content !== revision.content,
    statusChanged: previous.status !== revision.status,
    fromStatus: previous.status,
    fromContentChars: previous.content.length,
    toContentChars: revision.content.length,
  };
}

export type KnowledgePreview = {
  /** The search tokens the query decomposes into — the actual retrieval key. */
  tokens: string[];
  entries: { id: string; category: KnowledgeCategory; title: string }[];
  examples: { id: string; question: string }[];
  /** The exact block the model would receive for this query — rendered, never simulated. */
  block: string;
};

/**
 * What a given query would load, using the SAME approved-only loaders and the SAME
 * renderer the conversation uses at turn time. No model call, no fabrication: the
 * owner sees precisely the bytes that would enter the prompt (or "" when nothing
 * matches), so retrieval can be verified without pretending to retrain anything.
 * Errors propagate here — a preview that silently returned nothing would lie.
 */
export async function previewKnowledgeBlock(supabase: SupabaseClient, message: string): Promise<KnowledgePreview> {
  const tokens = searchTokens(message);
  const [entries, examples] = await Promise.all([
    loadApprovedKnowledge(supabase, message),
    loadApprovedExamples(supabase, message),
  ]);
  return {
    tokens,
    entries: entries.map((entry) => ({ id: entry.id, category: entry.category, title: entry.title })),
    examples: examples.map((example) => ({ id: example.id, question: example.question })),
    block: renderKnowledgeBlock(entries, examples),
  };
}

// ---------------------------------------------------------------------------
// Retrieval — the ONLY paths the conversation imports. Read-only, approved-only.
// ---------------------------------------------------------------------------

/** Message → search tokens (words of 3+ chars, punctuation stripped, capped). */
export function searchTokens(message: string, max = 4): string[] {
  const words = message
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 3);
  return [...new Set(words)].slice(0, max);
}

export async function loadApprovedKnowledge(
  supabase: SupabaseClient,
  message: string,
  limit = 3,
): Promise<KnowledgeRow[]> {
  const tokens = searchTokens(message);
  if (tokens.length === 0) return [];
  // OR of ILIKEs across title and content. Tokens are alphanumeric-only (searchTokens
  // strips everything else), so no wildcard characters survive into the pattern.
  const clauses = tokens.flatMap((token) => [`title.ilike.%${token}%`, `content.ilike.%${token}%`]);
  const { data, error } = await supabase
    .from("nextvo_zenitsu_knowledge")
    .select("id,category,title,content,status,created_at,updated_at")
    .eq("status", "approved")
    .or(clauses.join(","))
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  // Defence in depth: even if a row arrived with the wrong status, it does not render.
  return ((data ?? []) as KnowledgeRow[]).filter((row) => row.status === "approved");
}

export async function loadApprovedExamples(
  supabase: SupabaseClient,
  message: string,
  limit = 2,
): Promise<TeachExampleRow[]> {
  const tokens = searchTokens(message);
  if (tokens.length === 0) return [];
  const clauses = tokens.map((token) => `question.ilike.%${token}%`);
  const { data, error } = await supabase
    .from("nextvo_zenitsu_teach_examples")
    .select("id,question,preferred_answer,explanation,category,status,created_at,updated_at")
    .eq("status", "approved")
    .or(clauses.join(","))
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return ((data ?? []) as TeachExampleRow[]).filter((row) => row.status === "approved");
}

/** Pure renderer — truncated, labelled, and explicit about what it is not. */
export function renderKnowledgeBlock(entries: readonly KnowledgeRow[], examples: readonly TeachExampleRow[]): string {
  const safeEntries = entries.filter((entry) => entry.status === "approved").slice(0, 3);
  const safeExamples = examples.filter((example) => example.status === "approved").slice(0, 2);
  if (safeEntries.length === 0 && safeExamples.length === 0) return "";

  const lines: string[] = ["## Owner-approved knowledge (retrieved for this message)"];
  lines.push(
    "Guidance the owner approved. Use it when relevant. It is NOT a database figure:",
    "never quote these as sales, stock, revenue or counts — the tools remain the only",
    "source for numbers, and current tool data wins if anything conflicts.",
  );
  for (const entry of safeEntries) {
    lines.push(`- [${entry.category}] ${entry.title}: ${entry.content.replace(/\s+/g, " ").slice(0, 600)}`);
  }
  if (safeExamples.length > 0) {
    lines.push("", "### Owner-approved answer examples");
    for (const example of safeExamples) {
      lines.push(
        `- Q: ${example.question.replace(/\s+/g, " ").slice(0, 300)}`,
        `  A: ${example.preferred_answer.replace(/\s+/g, " ").slice(0, 400)}`,
        `  Why: ${example.explanation.replace(/\s+/g, " ").slice(0, 300)}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * The turn-time retrieval entry point: read-only, approved-only, failure-swallowed
 * (a knowledge read failure must never fail the answer — same rule as memories).
 */
export async function knowledgePromptBlock(supabase: SupabaseClient, message: string): Promise<string> {
  try {
    const [entries, examples] = await Promise.all([
      loadApprovedKnowledge(supabase, message),
      loadApprovedExamples(supabase, message),
    ]);
    return renderKnowledgeBlock(entries, examples);
  } catch {
    return "";
  }
}
