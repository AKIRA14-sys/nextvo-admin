import type { SpecificationField } from "./product-specifications";
import type { AiDraft } from "./server/nvidia";

/**
 * Prompt construction for "Draft with AI". Pure functions only, so the rules that
 * keep a model from inventing facts are testable without calling anything.
 *
 * The central rule: the model may only reorganise text that is present in the source.
 * Anything else must be reported as missing. A marketplace listing routinely omits
 * wattage, blade material and model number, and a plausible guess written into a
 * product page is a returned item, not a convenience.
 */

export type DraftSource = {
  title: string;
  brand?: string | null;
  description?: string | null;
  features?: string[] | null;
  specifications?: Record<string, string> | null;
};

/** Caps the source we send: the handoff already limits description to 4000 chars. */
export const MAX_SOURCE_CHARS = 6000;

export const AI_SYSTEM_PROMPT = [
  "You are a careful catalogue assistant for a Nigerian online store.",
  "You receive a supplier product listing and reformat it for the store's own product page.",
  "",
  "Absolute rules:",
  "1. Use ONLY facts written in the listing you are given. Never add a specification,",
  "   measurement, material, colour, or box item that is not explicitly stated. If the",
  "   listing does not say the wattage, you do not know the wattage.",
  '2. Never guess a number from what the product "usually" is. Mark it as missing instead.',
  "3. Copy brand names and model numbers exactly as written.",
  "4. Fix the supplier's broken punctuation and run-on sentences, but do not change meaning.",
  "5. Write in plain, simple English that a Nigerian shopper reads easily.",
  "",
  "Return ONE JSON object with exactly these keys:",
  '  "description": string — a short product description (max 900 characters) using only',
  "     facts from the listing. No price, no delivery promises, no warranty unless stated.",
  '  "whats_in_the_box": string[] — only items the listing explicitly lists. Empty array if',
  "     the listing does not say what is included. Never infer from photos.",
  '  "how_to_use": string[] — plain-English steps, each taken from usage or safety text in',
  "     the listing. Empty array if the listing has no usage information.",
  '  "specifications": [{"key": string, "value": string}] — only for the field keys',
  "     listed below, and only when the listing states the value. Omit a field you",
  "     cannot find; never send an empty or placeholder value.",
  '  "not_found": string[] — the field keys from the list below that the listing does',
  "     not mention anywhere.",
  "",
  "Return JSON only. No explanation, no markdown.",
].join("\n");

/**
 * Renders the category's fields so the model knows exactly which keys are allowed.
 * Labels and units are included because they carry meaning the key alone loses.
 */
export function describeFields(fields: readonly SpecificationField[]): string {
  if (!fields.length) return "(no category chosen, so no specification fields are available)";
  return fields
    .map((field) => {
      const bits = [`key "${field.key}"`, `label "${field.label}"`, `type ${field.type}`];
      if (field.unit) bits.push(`unit ${field.unit}`);
      if (field.units?.length) bits.push(`units ${field.units.join(" or ")}`);
      if (field.options?.length) bits.push(`one of: ${field.options.slice(0, 12).join(", ")}`);
      return `- ${bits.join(" · ")}`;
    })
    .join("\n");
}

/** Flattens the supplier metadata into the compact block the model reads. */
export function buildSourceBlock(source: DraftSource, maxChars = MAX_SOURCE_CHARS): string {
  const lines: string[] = [];
  const push = (label: string, value: string | null | undefined) => {
    const cleaned = (value ?? "").replace(/\s+/g, " ").trim();
    if (cleaned) lines.push(`${label}: ${cleaned}`);
  };

  push("Title", source.title);
  push("Brand", source.brand);
  push("Description", source.description);

  const features = (source.features ?? []).map((item) => item.trim()).filter(Boolean);
  if (features.length) {
    lines.push("Features supplied:");
    for (const feature of features.slice(0, 40)) lines.push(`- ${feature}`);
  }

  const specs = Object.entries(source.specifications ?? {}).filter(([, value]) => value?.trim());
  if (specs.length) {
    lines.push("Specification table supplied:");
    for (const [key, value] of specs.slice(0, 40)) lines.push(`- ${key}: ${value.trim()}`);
  }

  const block = lines.join("\n");
  // Truncation is stated plainly so the model knows the listing ends, rather than
  // assuming the missing tail means the information does not exist.
  return block.length > maxChars ? `${block.slice(0, maxChars)}\n[listing truncated]` : block;
}

export type DraftFieldSummary = {
  found: { key: string; value: string }[];
  missing: string[];
  descriptionChanged: boolean;
  howToUse: string[];
  boxItems: string[];
};

/**
 * Reconciles a validated AI draft against the category template.
 *
 * Missing fields are the union of what the model reported as absent and what it simply
 * never mentioned, so the "needs manual entry" count cannot be understated by a model
 * that forgets to list a key.
 */
export function summariseDraft(
  draft: AiDraft,
  fields: readonly SpecificationField[],
  originalDescription: string,
): DraftFieldSummary {
  const found = draft.specifications;
  const foundKeys = new Set(found.map((entry) => entry.key));
  // Derived from the template rather than from the model's own `not_found` list, so a
  // key the model simply forgot to mention still surfaces as needing manual entry.
  const missing = fields
    .filter((field) => !foundKeys.has(field.key) && field.key !== "brand")
    .map((field) => field.key);

  return {
    found,
    missing,
    descriptionChanged: draft.description.trim().length > 0 && draft.description.trim() !== originalDescription.trim(),
    howToUse: draft.how_to_use.map((step) => step.trim()).filter(Boolean),
    boxItems: draft.whats_in_the_box.map((item) => item.trim()).filter(Boolean),
  };
}

/** One-line result sentence for the toast, so the owner knows what happened without scrolling. */
export function draftResultMessage(summary: DraftFieldSummary, totalFields: number): string {
  const needed = summary.missing.length;
  const found = summary.found.length;
  if (!found && !summary.howToUse.length && !summary.boxItems.length && !summary.descriptionChanged) {
    return "The AI could not find anything usable in this listing. Nothing was changed.";
  }
  const parts = [`Found ${found} of ${totalFields} specification${totalFields === 1 ? "" : "s"}`];
  if (summary.howToUse.length)
    parts.push(`${summary.howToUse.length} how-to step${summary.howToUse.length === 1 ? "" : "s"}`);
  if (summary.boxItems.length)
    parts.push(`${summary.boxItems.length} box item${summary.boxItems.length === 1 ? "" : "s"}`);
  const head = parts.join(", ");
  return needed
    ? `${head}. ${needed} field${needed === 1 ? "" : "s"} need manual entry — check the box or the label.`
    : `${head}. Review the draft before saving.`;
}
