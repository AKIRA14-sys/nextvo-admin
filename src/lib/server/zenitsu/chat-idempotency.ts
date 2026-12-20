/**
 * Chat-turn idempotency decisions (master brief §1.9).
 *
 * A retried network request must not duplicate the owner's message or pay for a
 * second answer. The screen generates one uuid per logical send and reuses it on
 * retry; this module holds the pure decisions the route makes from what the database
 * already holds, plus the two Postgres error classifications the route must
 * recognise. Pure on purpose: the retry matrix is the part worth testing directly,
 * and it does not need a database to be wrong.
 */

/** What the stored transcript says about one keyed send. */
export type ChatTurnDecision =
  /** Nothing stored for this key: claim the key, then answer. */
  | { kind: "fresh" }
  /** The question and a real answer are stored: return the answer, run nothing. */
  | { kind: "replay"; reply: StoredChatReply }
  /**
   * The question is stored but no answer is (the first attempt failed or is still
   * running): answer without inserting the question a second time.
   */
  | { kind: "answer" };

export type StoredChatReply = {
  content: string;
  provider: string | null;
  model: string | null;
};

export type ClaimedUserRow = {
  id: number;
  conversation_id: string;
};

/**
 * Decide from the stored rows for a client message key.
 *
 * `reply` is the first assistant row after the claimed question; a null provider
 * means a failed stored reply, which is never replayed as if it were an answer —
 * the same rule `loadRecentTurns` uses to keep failed turns out of the prompt.
 */
export function chatTurnDecision(
  claimed: ClaimedUserRow | null,
  reply: (StoredChatReply & { provider: string | null }) | null,
): ChatTurnDecision {
  if (!claimed) return { kind: "fresh" };
  if (reply && reply.provider) return { kind: "replay", reply };
  return { kind: "answer" };
}

type PgLikeError = { code?: string; message?: string } | null | undefined;

/**
 * The key column does not exist yet — migration not applied.
 *
 * Idempotency is an enhancement, not a dependency: when the column is missing the
 * route must fall back to today's behaviour (the send works, retries may duplicate)
 * instead of failing every keyed send. Only the two catalog codes Postgres uses for
 * a missing column/relation qualify; anything else is a real error.
 */
export function isMissingKeyColumn(error: PgLikeError): boolean {
  if (!error) return false;
  if (error.code === "42703" || error.code === "42P01") return true;
  return /column .*client_message_id.* does not exist|relation .* does not exist/i.test(error.message ?? "");
}

/** Unique violation — someone else already claimed this exact key. */
export function isUniqueViolation(error: PgLikeError): boolean {
  if (!error) return false;
  if (error.code === "23505") return true;
  return /duplicate key value|unique constraint/i.test(error.message ?? "");
}
