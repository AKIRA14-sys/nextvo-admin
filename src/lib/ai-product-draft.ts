import type { SpecificationField } from "./product-specifications";
import type { AiDraft } from "./server/nvidia";

/**
 * Prompt construction for AI drafting. Pure functions only, so the rules that keep a
 * model from inventing facts are testable without calling anything.
 *
 * Two modes, because the catalogue contains two kinds of product:
 *
 * - `supplier` — a marketplace listing was imported. The model may reorganise that
 *   text and nothing else. A Jumia listing routinely omits wattage, blade material and
 *   model number, and a plausible guess written onto a product page is a returned item.
 * - `brief` — the owner typed the facts for a product with no supplier listing (print
 *   on demand, anime merchandise, anything designed in-house). The same no-invention
 *   rule applies, but the source is now the owner's own words: the model may write
 *   freely about what they asserted, and nothing beyond it.
 * - `paste` — the owner pasted a product description they were given. The job is to
 *   WRITE the practical guides from it: what is in the box and how to use it. This mode
 *   is allowed to state obvious packaging contents (the device itself, a charging cable
 *   when a battery is described) because a listing that omits them is the normal case,
 *   not an edge case, and a blank "What's in the box" helps nobody. It flags anything it
 *   assumed so the owner can correct it before saving.
 *
 * The rule is identical in both modes; only the source of truth changes.
 */

export type DraftMode = "supplier" | "brief" | "paste";

export type DraftSource = {
  title: string;
  brand?: string | null;
  description?: string | null;
  features?: string[] | null;
  specifications?: Record<string, string> | null;
};

/** Caps the source we send: the handoff already limits description to 4000 chars. */
export const MAX_SOURCE_CHARS = 6000;
/** The owner-typed brief is short by nature; cap it well below the listing allowance. */
export const MAX_BRIEF_CHARS = 2000;

const SHARED_RULES = [
  "You are a careful catalogue assistant for a Nigerian online store.",
  "",
  "Absolute rules, in order of importance:",
  "1. Use ONLY the facts you are given. Never state a measurement, material, colour,",
  "   capacity or box item that was not provided to you.",
  '2. Never guess a number from what the product "usually" is. If you are not told the',
  "   wattage, you do not know the wattage — leave the field empty instead.",
  "3. Copy brand names, model numbers and series names exactly as written.",
  "4. Write in plain, simple English that a Nigerian shopper reads easily. No hype, no",
  "   exclamation marks, no invented claims about durability or ratings.",
  "5. Never mention price, delivery speed, returns or warranty unless you were told them.",
];

const OUTPUT_SHAPE_EXTENDED = [
  "Return ONE JSON object with exactly these keys:",
  '  "description": string — a plain product description, max 900 characters, built only',
  "     from the facts you were given.",
  '  "whats_in_the_box": string[] — the items the buyer receives.',
  '  "how_to_use": string[] — plain-English steps.',
  '  "specifications": [{"key": string, "value": string}] — only the field keys below, and',
  "     only when the value was given to you.",
  '  "not_found": string[] — the field keys below that the input does not cover.',
  '  "assumed": string[] — one short line for each thing you added that was not stated.',
  "",
  "Return JSON only. No explanation, no markdown.",
];

const OUTPUT_SHAPE = [
  "Return ONE JSON object with exactly these keys:",
  '  "description": string — a plain product description, max 900 characters, built only',
  "     from the facts you were given.",
  '  "whats_in_the_box": string[] — only items explicitly listed. Empty array if nothing',
  "     says what is included. Never infer contents.",
  '  "how_to_use": string[] — practical steps written only from usage or safety details you',
  "     were given. Empty array if none were provided.",
  '  "specifications": [{"key": string, "value": string}] — only the field keys below, and',
  "     only when the value was given to you. Omit anything you cannot source.",
  '  "not_found": string[] — the field keys below that the input does not cover.',
  "",
  "Return JSON only. No explanation, no markdown.",
];

export const AI_SYSTEM_PROMPT = [...SHARED_RULES, "", ...OUTPUT_SHAPE].join("\n");

/**
 * Supplier mode: the input is a marketplace listing, so the model's job is to
 * restructure, not to write. Saying so explicitly is what keeps a model from filling
 * an empty `power` field with a confident guess.
 */
export const SUPPLIER_SYSTEM_PROMPT = [
  ...SHARED_RULES,
  "",
  "You are given an imported supplier listing. Your job is to REORGANISE it: move the",
  "supplier's own words into the right fields, fix broken punctuation and run-on",
  "sentences, and translate manufacturer boilerplate into plain English.",
  "Do not add selling copy the supplier did not support. A field you cannot source from",
  'the listing belongs in "not_found", not in your answer.',
  "",
  ...OUTPUT_SHAPE,
].join("\n");

/**
 * Brief mode: the owner asserted the facts. Here the model is allowed to write attractively
 * — that is the whole point — but every sentence must still trace back to the brief.
 */
export const BRIEF_SYSTEM_PROMPT = [
  ...SHARED_RULES,
  "",
  "You are given short notes the store owner typed about their own product. Write the",
  "listing from those notes: turn them into a description that reads well and sells",
  'honestly. The notes may be terse ("10000mAh, 2 ports, 22.5W, black"); expand them into',
  "proper sentences, but do not introduce a fact that is not in the notes.",
  "Unlike a supplier listing, the notes are the owner's own knowledge — treat every item",
  "in them as confirmed and use it confidently.",
  "",
  ...OUTPUT_SHAPE,
].join("\n");

/**
 * Paste mode: the owner hands over a description and expects guides back.
 *
 * This is deliberately more permissive than the other two modes, because it answers a
 * different question. "What is in the box" is not usually written on a marketplace
 * listing, yet every product has an answer — and a customer who cannot see the contents
 * assumes the worst. So this mode may state the obvious contents: the product itself, a
 * charging cable when the description mentions a rechargeable battery, a manual when it
 * mentions settings. Anything it had to assume goes in `assumed` so the owner can fix it.
 */
export const PASTE_SYSTEM_PROMPT = [
  ...SHARED_RULES,
  "",
  "You are given a product description. Your job is to write two practical sections that",
  "shoppers need and that the description usually leaves out.",
  "",
  '1. "whats_in_the_box" — what the buyer physically receives. Include the product itself',
  "   and any item the description implies is needed to use it: a charging cable when it",
  "   says the device is rechargeable, a manual when it mentions settings or buttons, a",
  "   measuring cup when it mentions volume. Do not invent extra accessories, free gifts,",
  "   or a second battery. Three to six items is normal.",
  '2. "how_to_use" — four to six plain-English steps a first-time buyer can follow.',
  "   Start from what the description says (charging, first use, controls, cleaning,",
  "   safety limits) and fill gaps with standard, safe practice for that kind of product:",
  "   charge before first use, clean before first use, do not block vents. Never give",
  "   advice that could damage the item or endanger the buyer.",
  "",
  'For anything you had to assume rather than read, add it to the "assumed" array in',
  'plain words, for example "A charging cable is included" or "It has a power button".',
  "",
  ...OUTPUT_SHAPE_EXTENDED,
].join("\n");

/** Picks the prompt for the mode. Kept explicit so a wrong mode can never silently apply. */
export function systemPromptFor(mode: DraftMode): string {
  if (mode === "brief") return BRIEF_SYSTEM_PROMPT;
  if (mode === "paste") return PASTE_SYSTEM_PROMPT;
  return SUPPLIER_SYSTEM_PROMPT;
}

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

/**
 * Renders the owner's notes for brief mode.
 *
 * The title and brand are included because the owner typed them too, but the notes stay
 * the centre of the block — they are the only place new facts may come from.
 */
export function buildBriefBlock(
  notes: string,
  title: string,
  brand?: string | null,
  maxChars = MAX_BRIEF_CHARS,
): string {
  const lines = ["Facts supplied by the store owner:"];
  const cleanedNotes = notes.replace(/\s+/g, " ").trim();
  lines.push(cleanedNotes.length > maxChars ? `${cleanedNotes.slice(0, maxChars)} [notes truncated]` : cleanedNotes);
  const cleanedBrand = (brand ?? "").trim();
  if (cleanedBrand) lines.push(`Brand: ${cleanedBrand}`);
  lines.push(`Product name: ${title.trim()}`);
  return lines.join("\n");
}

/**
 * Renders pasted text for paste mode.
 *
 * The pasted text IS the source, so it is sent whole (up to the cap) rather than being
 * squeezed into the supplier block's field labels. The title is included only as context.
 */
export function buildPasteBlock(pasted: string, title: string, brand?: string | null, maxChars = 6000): string {
  const cleaned = pasted.replace(/\s+/g, " ").trim();
  const body = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)} [description truncated]` : cleaned;
  const lines = ["Product description supplied by the store owner:", body];
  const cleanedBrand = (brand ?? "").trim();
  if (cleanedBrand) lines.push(`Brand: ${cleanedBrand}`);
  if (title.trim()) lines.push(`Product name: ${title.trim()}`);
  return lines.join("\n");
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
 * Missing fields are derived from the template rather than from the model's own
 * `not_found` list, so a key it simply forgot to mention still reaches the owner as
 * needing manual entry.
 */
export function summariseDraft(
  draft: AiDraft,
  fields: readonly SpecificationField[],
  originalDescription: string,
): DraftFieldSummary {
  const found = draft.specifications;
  const foundKeys = new Set(found.map((entry) => entry.key));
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
export function draftResultMessage(
  summary: DraftFieldSummary,
  totalFields: number,
  mode: DraftMode = "supplier",
): string {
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
  if (!needed) return `${head}. Review the draft before saving.`;
  const fields = `${needed} field${needed === 1 ? "" : "s"}`;
  if (mode === "paste") {
    // The owner asked for the guides. Blank specification fields are expected, so this
    // points back at the thing they wanted rather than nagging about what they did not.
    return `${head}. Check the guides below and fix anything that is not true. ${fields} could not be filled from this text.`;
  }
  return mode === "brief"
    ? `${head}. ${fields} not covered by your notes — add them if you want them filled.`
    : `${head}. ${fields} need manual entry — check the box or the label.`;
}

/**
 * How many of the category's fields a supplier listing actually supplies a value for.
 *
 * Two earlier attempts at this signal were wrong, and the reasons matter:
 *
 * - Counting characters read 741 characters of safety warnings as "plenty of text"
 *   while the listing covered one of six fields.
 * - Searching the prose for a field's name missed "43 inch" for `screen_size` and
 *   credited "do not run at max power" as a wattage for `power`.
 *
 * So this counts structured evidence only: spec-table rows whose label maps onto a
 * template field and whose value is real rather than "See description", plus the
 * feature bullets. That is exactly the raw material a draft can be built from, and it
 * cannot be fooled by prose that merely mentions a word.
 */
export type SourceSignal = {
  /** Template fields with a supplied value, derived from the spec table. */
  covered: string[];
  /** Fields the category asks for, excluding brand which the form supplies separately. */
  total: number;
  /** Supplied facts as a share of fields asked for, clamped to 1. */
  coverage: number;
  descriptionChars: number;
  featureCount: number;
  /** Spec-table rows that are not placeholders, whether or not they map to a field. */
  specRows: number;
};

/** Values that look like data but tell you nothing, seen on real marketplace listings. */
const PLACEHOLDER_VALUE = /^(?:see (?:the )?(?:description|details|photos?)|n\/?a|none|null|-+)$/i;

/**
 * Below this share of the category's fields, a listing is not worth a drafting request.
 * Two of six fields is 33%; a listing covering 40% of what the category asks for is
 * worth a try.
 */
export const THIN_COVERAGE = 0.4;

function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function measureSource(source: DraftSource, fields: readonly SpecificationField[] = []): SourceSignal {
  const asked = fields.filter((field) => field.key !== "brand");

  // Real spec rows: a label, and a value that is not a placeholder.
  const rows = Object.entries(source.specifications ?? {}).filter(
    ([key, value]) =>
      key.trim().length > 0 &&
      typeof value === "string" &&
      value.trim().length > 0 &&
      !PLACEHOLDER_VALUE.test(value.trim()),
  );
  const covered = rows.map(([key]) => matchFieldKey(key, asked)).filter((key): key is string => Boolean(key));
  const unique = Array.from(new Set(covered));

  const featureCount = (source.features ?? []).filter((item) => item.trim().length > 0).length;
  const supplied = unique.length + featureCount;
  const coverage = asked.length ? Math.min(1, supplied / asked.length) : 0;

  return {
    covered: unique,
    total: asked.length,
    coverage,
    descriptionChars: (source.description ?? "").replace(/\s+/g, " ").trim().length,
    featureCount,
    specRows: rows.length,
  };
}

/**
 * Decides whether drafting this listing is worth a request.
 *
 * Returns the same shape either way so the UI can always explain itself, and the reason
 * names the actual gap rather than a generic warning. This is advice, not a gate: the
 * owner can still draft if they disagree with it.
 */
export function assessSource(
  source: DraftSource,
  fields: readonly SpecificationField[] = [],
): { thin: boolean; reason: string; advice: string } {
  const signal = measureSource(source, fields);

  // No category chosen means coverage cannot be measured, because there is no list of
  // fields to measure against. Fall back to asking whether any text exists at all.
  if (!signal.total) {
    const hasText = Boolean((source.description ?? "").trim() || signal.featureCount || signal.specRows);
    return hasText
      ? { thin: false, reason: "", advice: "" }
      : {
          thin: true,
          reason: "There is no supplier text on this product.",
          advice: "Type the facts in the box below and let AI write the listing from them.",
        };
  }

  if (signal.coverage >= THIN_COVERAGE) return { thin: false, reason: "", advice: "" };

  const supplied = signal.covered.length;
  return {
    thin: true,
    reason: supplied
      ? `This listing supplies a value for only ${supplied} of the ${signal.total} fields this category asks for.`
      : `This listing supplies no values for the ${signal.total} fields this category asks for.`,
    advice:
      signal.descriptionChars < 200
        ? "Type the facts in the box below instead — AI writes far more from your notes than from an empty listing."
        : "Type the missing facts in the box below so AI can write a complete listing.",
  };
}

/**
 * Maps a supplier specification label onto a template key, so a listing that already
 * names "Max Output" is recognised as covering `max_output` when measuring, and so
 * brief-mode input can pre-fill the right field.
 */
export function matchFieldKey(label: string, fields: readonly SpecificationField[]): string | null {
  const target = normalise(label);
  if (!target) return null;
  const exact = fields.find((field) => normalise(field.key) === target || normalise(field.label) === target);
  return exact?.key ?? null;
}
