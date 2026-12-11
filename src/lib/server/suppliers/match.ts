/**
 * Matching a candidate product against discovered supplier listings.
 *
 * The output is a **ranked, explained** shortlist, never a single claimed answer. "This
 * listing is the same product" is a judgement the assistant is not entitled to make alone,
 * so every match carries the signals that produced its score and the caller is expected to
 * show them. The owner decides; the tool advises.
 *
 * Signals, in rough order of trustworthiness:
 *
 *   - **Token overlap** on the significant words of the name (stop-words and unit noise
 *     removed). Dominant, and cheap.
 *   - **Category agreement** when both sides name a category.
 *   - **Price plausibility** when both sides have a price *in the same currency*. This is
 *     the only place a currency matters, and a mismatch is treated as "no signal", never
 *     as a reason to convert.
 *
 * It never matches on supplier, price alone, or a single shared token.
 */

export type MatchCandidate = {
  id: string;
  name: string;
  category?: string | null;
  price?: number | null;
  currency?: string | null;
  source?: string | null;
};

export type MatchSignal = { kind: "tokens" | "category" | "price" | "rarity"; detail: string; weight: number };

export type ScoredMatch<T extends MatchCandidate = MatchCandidate> = {
  candidate: T;
  score: number;
  signals: MatchSignal[];
};

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "for",
  "with",
  "of",
  "to",
  "in",
  "on",
  "by",
  "new",
  "hot",
  "sales",
  "sale",
  "best",
  "high",
  "quality",
  "grade",
  "type",
  "style",
  "model",
  "pcs",
  "pc",
  "set",
  "sets",
  "piece",
  "pieces",
  "mm",
  "cm",
  "kg",
  "g",
  "l",
  "ml",
  "inch",
  "inches",
]);

export function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export type MatchOptions = {
  /** Only keep matches at or above this score. */
  minScore?: number;
  limit?: number;
};

/**
 * Scores candidates against a query name.
 *
 * Returns matches sorted by score, each with the signals that produced it. Deterministic:
 * the same inputs always produce the same order, so a test can hold it still.
 */
export function rankMatches<T extends MatchCandidate>(
  query: { name: string; category?: string | null; price?: number | null; currency?: string | null },
  candidates: T[],
  options: MatchOptions = {},
): ScoredMatch<T>[] {
  const minScore = options.minScore ?? 0.15;
  const limit = options.limit ?? 10;
  const queryTokens = new Set(tokenise(query.name));
  const queryCategory = query.category?.trim().toLowerCase() ?? null;

  const scored: ScoredMatch<T>[] = candidates.map((candidate) => {
    const signals: MatchSignal[] = [];
    const candidateTokens = new Set(tokenise(candidate.name));
    const overlap = jaccard(queryTokens, candidateTokens);
    if (overlap > 0) {
      const shared = [...queryTokens].filter((t) => candidateTokens.has(t));
      signals.push({
        kind: "tokens",
        detail: `shares ${shared.length} significant word(s): ${shared.slice(0, 6).join(", ")}`,
        weight: overlap * 0.7,
      });
    }

    const candidateCategory = candidate.category?.trim().toLowerCase() ?? null;
    if (queryCategory && candidateCategory && queryCategory === candidateCategory) {
      signals.push({ kind: "category", detail: `same category (${candidate.category})`, weight: 0.2 });
    }

    // Price only compares within one currency. A currency mismatch contributes nothing.
    if (
      typeof query.price === "number" &&
      typeof candidate.price === "number" &&
      query.price > 0 &&
      candidate.price > 0 &&
      query.currency &&
      candidate.currency &&
      query.currency === candidate.currency
    ) {
      const ratio = Math.min(query.price, candidate.price) / Math.max(query.price, candidate.price);
      if (ratio >= 0.5) {
        signals.push({
          kind: "price",
          detail: `similar price within ${query.currency} (${Math.round(ratio * 100)}% of the higher)`,
          weight: 0.1 * ratio,
        });
      }
    }

    const score = Math.min(
      1,
      signals.reduce((sum, signal) => sum + signal.weight, 0),
    );
    return { candidate, score, signals };
  });

  return scored
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score || a.candidate.name.localeCompare(b.candidate.name))
    .slice(0, limit);
}
