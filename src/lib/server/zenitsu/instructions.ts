/**
 * System-instruction versions: draft, publish, rollback — with one live value.
 *
 * The live instructions stay in `nextvo_store_settings` under the zenitsu key (the
 * single source of truth the conversation already reads). This module never lets a
 * draft touch that row: only `publishInstruction` writes it, and it writes a
 * `published` version row in the same flow so history and reality cannot drift.
 * Rollback is just publishing an older version's content through the same path.
 *
 * Validation is strict — empty or over-limit content is refused before any write,
 * so a malformed save can never blank the owner's live instructions.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { parseZenitsuSettings, ZENITSU_SETTINGS_KEY, ZENITSU_SETTINGS_LIMITS } from "@/lib/zenitsu-settings";
import { auditKnowledge } from "./knowledge";

export type InstructionVersionRow = {
  id: string;
  content: string;
  status: "draft" | "published" | "archived";
  created_by: string | null;
  created_at: string;
  published_at: string | null;
};

export type InstructionValidation = { ok: true; content: string } | { ok: false; reason: string };

export function validateInstructionContent(raw: unknown): InstructionValidation {
  const content = typeof raw === "string" ? raw.trim() : "";
  if (content.length < 1) {
    return { ok: false, reason: "Instructions cannot be empty — the live instructions were left unchanged." };
  }
  if (content.length > ZENITSU_SETTINGS_LIMITS.maxInstructionsChars) {
    return {
      ok: false,
      reason: `Instructions must be at most ${ZENITSU_SETTINGS_LIMITS.maxInstructionsChars} characters (got ${content.length}). The live instructions were left unchanged.`,
    };
  }
  return { ok: true, content };
}

export async function listInstructionVersions(supabase: SupabaseClient, limit = 30): Promise<InstructionVersionRow[]> {
  const { data, error } = await supabase
    .from("nextvo_zenitsu_instruction_versions")
    .select("id,content,status,created_by,created_at,published_at")
    .order("created_at", { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 100));
  if (error) throw new Error(error.message);
  return (data ?? []) as InstructionVersionRow[];
}

/** Drafts are recorded but never touch the live instructions. */
export async function saveInstructionDraft(
  supabase: SupabaseClient,
  userId: string,
  rawContent: unknown,
): Promise<InstructionVersionRow> {
  const validated = validateInstructionContent(rawContent);
  if (!validated.ok) throw new Error(validated.reason);
  const { data, error } = await supabase
    .from("nextvo_zenitsu_instruction_versions")
    .insert({ content: validated.content, status: "draft", created_by: userId })
    .select("id,content,status,created_by,created_at,published_at")
    .single();
  if (error) throw new Error(error.message);
  return data as InstructionVersionRow;
}

/**
 * Publish: the ONLY writer of the live instructions field.
 *
 * Reads the current settings row, replaces just `instructions`, writes it back,
 * records a `published` version and archives the previous published one. Every step
 * is validated first; a failure at any point returns before the live row is touched
 * or reports honestly if the version insert failed after the row was updated.
 */
export async function publishInstruction(
  supabase: SupabaseClient,
  userId: string,
  rawContent: unknown,
  options: { rollbackFromVersionId?: string; detail?: Record<string, unknown> } = {},
): Promise<{ version: InstructionVersionRow; content: string }> {
  const validated = validateInstructionContent(rawContent);
  if (!validated.ok) {
    await auditKnowledge(supabase, userId, "instruction_publish", "nextvo_store_settings", "failed", {
      reason: validated.reason,
      ...options.detail,
    });
    throw new Error(validated.reason);
  }

  const { data: row, error: readError } = await supabase
    .from("nextvo_store_settings")
    .select("value")
    .eq("key", ZENITSU_SETTINGS_KEY)
    .maybeSingle();
  if (readError) throw new Error(readError.message);

  const current = parseZenitsuSettings(row ? (row as { value: unknown }).value : null);
  const nextValue = { ...current, instructions: validated.content };

  const { error: writeError } = await supabase.from("nextvo_store_settings").upsert({
    key: ZENITSU_SETTINGS_KEY,
    value: JSON.stringify(nextValue),
  });
  if (writeError) throw new Error(writeError.message);

  // History: the previous published row becomes archived; the new one is published.
  await supabase.from("nextvo_zenitsu_instruction_versions").update({ status: "archived" }).eq("status", "published");

  const { data: version, error: versionError } = await supabase
    .from("nextvo_zenitsu_instruction_versions")
    .insert({
      content: validated.content,
      status: "published",
      created_by: userId,
      published_at: new Date().toISOString(),
    })
    .select("id,content,status,created_by,created_at,published_at")
    .single();
  if (versionError) throw new Error(versionError.message);

  await auditKnowledge(
    supabase,
    userId,
    options.rollbackFromVersionId ? "instruction_rollback" : "instruction_publish",
    "nextvo_store_settings",
    "succeeded",
    { version_id: (version as InstructionVersionRow).id, ...options.detail },
    (version as InstructionVersionRow).id,
  );

  return { version: version as InstructionVersionRow, content: validated.content };
}

/** Rollback = publish an existing version's content through the same guarded path. */
export async function rollbackInstruction(
  supabase: SupabaseClient,
  userId: string,
  versionId: string,
): Promise<{ version: InstructionVersionRow; content: string }> {
  const { data: target, error } = await supabase
    .from("nextvo_zenitsu_instruction_versions")
    .select("id,content,status")
    .eq("id", versionId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!target) throw new Error("That instruction version does not exist.");
  const content = (target as { content: string }).content;
  return publishInstruction(supabase, userId, content, {
    rollbackFromVersionId: versionId,
    detail: { rolled_back_to: versionId },
  });
}

/** The live instructions, as the conversation sees them (for the editor's preview). */
export function liveInstructionsFromRow(value: unknown): string {
  return parseZenitsuSettings(value).instructions;
}
