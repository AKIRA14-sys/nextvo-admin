/**
 * Phrase detection for the streaming voice pipeline.
 *
 * The model emits text token by token; Fish Audio speaks per request. Between them sits
 * this buffer, whose only job is to cut incoming deltas into phrases a human would say
 * aloud — complete sentences first, natural clause boundaries when a sentence runs long —
 * without ever cutting a number, an abbreviation, or the last words of a reply.
 *
 * Design rules, all learned from the failure modes they prevent:
 *
 * 1. **A boundary must be followed by whitespace (or the flush).** `"word."` at the end
 *    of a delta is not yet a sentence end — the next delta may be `"s"`. Waiting for
 *    whitespace costs one delta of latency and never splits a word.
 * 2. **Periods between digits are not boundaries.** `"3.5"` is one number; cutting it
 *    would speak "three" then "five".
 * 3. **Known abbreviations are not boundaries.** `"Mr. Adeniyi"` must not become two
 *    phrases. The list covers the forms that actually appear in business English, plus
 *    single-letter initials (`"J. K."`).
 * 4. **A long buffer without terminal punctuation still gets cut** — at the last comma,
 *    semicolon, colon or dash, else at the last space, else hard — so a model that
 *    forgets its periods cannot wedge the pipeline with an unspeakable megaphrase.
 * 5. **Tiny fragments accumulate.** `"Yes."` alone is not worth a TTS request; it joins
 *   the sentence after it. `flush()` releases whatever is left, so the final words are
 *    never lost.
 *
 * Pure and synchronous: no timers, no I/O. The streaming turn owns the concurrency.
 */

/** Abbreviations whose period does not end a sentence. Lower-case, without the dots. */
const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "st",
  "vs",
  "etc",
  "eg",
  "ie",
  "no",
  "approx",
  "fig",
  "inc",
  "ltd",
  "corp",
  "co",
  "dept",
  "univ",
  "jr",
  "sr",
  "am",
  "pm",
  "qty",
  "ave",
  "blvd",
  "rd",
]);

export type SentenceBufferOptions = {
  /** A phrase longer than this is cut at the last clause boundary, else the last space. */
  maxPhraseChars?: number;
  /** Phrases shorter than this wait for more text (released by `flush()` regardless). */
  minPhraseChars?: number;
};

const DEFAULT_MAX_PHRASE_CHARS = 420;
const DEFAULT_MIN_PHRASE_CHARS = 8;

/** Characters that may trail a terminal period and still belong to the sentence. */
const TRAILING_CLOSERS = "\"'”’)]}»";

export class SentenceBuffer {
  private buffer = "";
  /**
   * Raw text of boundary-terminated fragments too short to speak alone. They are
   * prefixed onto the next phrase ("Yes." + "I can see the order now.") instead of
   * being pushed back into the buffer — pushing back would re-find the same boundary
   * forever and stall the pipeline.
   */
  private held = "";
  private readonly maxPhraseChars: number;
  private readonly minPhraseChars: number;

  constructor(options: SentenceBufferOptions = {}) {
    this.maxPhraseChars = options.maxPhraseChars ?? DEFAULT_MAX_PHRASE_CHARS;
    this.minPhraseChars = options.minPhraseChars ?? DEFAULT_MIN_PHRASE_CHARS;
  }

  /**
   * Adds a delta and returns every phrase that is now complete, in order.
   *
   * A single delta can complete several sentences; a delta can also complete none.
   * Both are normal.
   */
  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    const phrases: string[] = [];

    for (;;) {
      const boundary = this.findBoundary();
      if (boundary === null) break;
      const raw = this.buffer.slice(0, boundary.end);
      this.buffer = this.buffer.slice(boundary.end).replace(/^\s+/, "");
      // The boundary ends at the punctuation, not the space after it, so a held
      // fragment must be rejoined with a real space: "Yes." + "I can see…".
      const combined = this.held ? `${this.held} ${raw}` : raw;
      const phrase = combined.trim();
      if (phrase.length >= this.minPhraseChars) {
        phrases.push(phrase);
        this.held = "";
      } else {
        // Too short to be worth its own synthesis: it waits for company — "Yes." joins
        // the sentence after it rather than becoming a separate, billed TTS request.
        this.held = combined;
      }
    }

    // No sentence end in sight and the buffer is huge: cut at the best clause point so
    // one punctuation-free paragraph cannot stall speech indefinitely. Repeated until
    // bounded: a single cut is not enough for a very long run-on.
    while (this.buffer.length > this.maxPhraseChars) {
      const cut = this.hardCutIndex();
      if (cut <= 0) break;
      const phrase = (this.held + this.buffer.slice(0, cut)).trim();
      this.buffer = this.buffer.slice(cut);
      this.held = "";
      if (phrase) phrases.push(phrase);
    }

    return phrases;
  }

  /** Releases whatever remains. Called when the model completes, fails, or is cancelled. */
  flush(): string | null {
    const rest = (this.held + this.buffer).trim();
    this.held = "";
    this.buffer = "";
    return rest || null;
  }

  /** Drops everything held — a round that resolved to tool calls discards its prose. */
  clear(): void {
    this.held = "";
    this.buffer = "";
  }

  /** Text held back but not yet spoken. For tests and diagnostics. */
  get pending(): string {
    return this.held + this.buffer;
  }

  /**
   * Index just past the first real sentence boundary, or null.
   *
   * "Real" means: terminal punctuation, optional trailing closers, then whitespace or
   * the end of the buffer — and none of the guards in `isBoundaryPeriod` say no.
   */
  private findBoundary(): { end: number } | null {
    const text = this.buffer;
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (char !== "." && char !== "?" && char !== "!" && char !== "\n") continue;

      // Newlines are always boundaries: a paragraph break is a spoken pause. The
      // newline itself is the whitespace, so no follower check is needed.
      if (char === "\n") return { end: i + 1 };

      if (char === "." && !this.periodCanEndSentence(i)) continue;

      // Swallow a run of terminators ("?!" — "…!") and any closing quotes/brackets.
      let end = i + 1;
      while (end < text.length && (text[end] === "?" || text[end] === "!")) end += 1;
      while (end < text.length && TRAILING_CLOSERS.includes(text[end])) end += 1;

      if (char === ".") {
        // A period must be followed by real whitespace before it counts. At the end of
        // the buffer the sentence may still be growing ("word." + "s"); `flush()` releases
        // a genuinely final period, so nothing is lost by waiting one delta.
        if (end >= text.length || !/\s/.test(text[end])) continue;
      } else if (!this.isFollowedByWhitespaceOrEnd(end)) {
        // "?"/"!" cannot extend a word, so the end of the buffer is enough for them.
        continue;
      }
      return { end };
    }
    return null;
  }

  private isFollowedByWhitespaceOrEnd(index: number): boolean {
    if (index >= this.buffer.length) return true;
    return /\s/.test(this.buffer[index]);
  }

  /** Guards for `.`: digits, initials, and known abbreviations. */
  private periodCanEndSentence(index: number): boolean {
    const text = this.buffer;

    // "3.5" / "v1.2" — a period between digits is decimal notation, not an end.
    if (index > 0 && /\d/.test(text[index - 1]) && index + 1 < text.length && /\d/.test(text[index + 1])) {
      return false;
    }

    // The word immediately before the period, keeping its own internal dots ("e.g").
    let start = index;
    while (start > 0 && /[A-Za-z.]/.test(text[start - 1])) start -= 1;
    const raw = text.slice(start, index).replace(/\.+$/, "");
    if (!raw) return true; // A digit or symbol precedes it: "40,000." ends the sentence.

    // Normalised lookup so "e.g." matches "eg" and "Mr." matches "mr".
    if (ABBREVIATIONS.has(raw.replace(/\./g, "").toLowerCase())) return false;

    // Dotted initials ("J.K.") and single-letter initials ("J. Smith") never end one.
    const segments = raw.split(".");
    if (segments.length > 1 && segments.every((segment) => segment.length === 1)) return false;
    if (raw.length === 1 && /[a-z]/i.test(raw)) return false;

    return true;
  }

  /** Best-effort cut point for an over-long punctuation-free buffer. */
  private hardCutIndex(): number {
    const limit = Math.min(this.maxPhraseChars, this.buffer.length);
    const clause = Math.max(
      this.buffer.lastIndexOf(",", limit),
      this.buffer.lastIndexOf(";", limit),
      this.buffer.lastIndexOf(":", limit),
      this.buffer.lastIndexOf("—", limit),
      this.buffer.lastIndexOf("-", limit),
    );
    if (clause > this.minPhraseChars) return clause + 1;
    const space = this.buffer.lastIndexOf(" ", limit);
    if (space > this.minPhraseChars) return space + 1;
    return limit;
  }
}
