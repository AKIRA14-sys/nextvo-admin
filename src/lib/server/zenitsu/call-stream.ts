import { SentenceBuffer } from "./sentence-buffer";

/**
 * The streaming answer phase shared by both call transports (browser and Android).
 *
 * One turn, one pipeline:
 *
 *   model deltas ──► transcript (`delta` events, provisional)
 *                └─► SentenceBuffer ─► phrase queue ─► TTS workers ─► ordered `audio_chunk`s
 *
 * The model keeps generating while earlier phrases are already being synthesised, so
 * the owner hears the first sentence before the last token exists. Three properties
 * are load-bearing:
 *
 * 1. **Tool rounds never reach the speaker.** As soon as a round's text looks like
 *    tool JSON (it contains `{`), further text is held; when the round resolves to
 *    tools, everything held — buffer, hold-back, queued and in-flight phrases — is
 *    dropped and cancelled. The owner hears the announced "one moment" line, never
 *    raw tool calls or a provisional figure a tool result may contradict.
 * 2. **Order is guaranteed by sequence, not by completion.** TTS workers may finish
 *    out of order; chunks are emitted strictly in phrase order, so playback never
 *    jumps. A phrase that fails is skipped in the sequence (and reported once), not
 *    replaced by a later phrase.
 * 3. **The final `done` event is authoritative.** Deltas are provisional; the payload
 *    `runAnswer` returns is what gets persisted by the route and what the client must
 *    treat as the answer.
 *
 * Cancellation: when `signal` aborts (client disconnected, call ended), queued work is
 * dropped, in-flight synthesis is aborted, and nothing further is emitted — an
 * abandoned request must not keep spending provider credits.
 */

export type CallStreamEvent =
  | { type: "status"; state: "thinking" | "generating_audio" | "completed" }
  | { type: "delta"; text: string }
  | { type: "tool"; tools: string[] }
  | { type: "audio_chunk"; sequence: number; audioBase64: string; contentType: string }
  | { type: "audio_error"; reason: string }
  | { type: "audio_done"; chunks: number }
  | { type: "done"; [key: string]: unknown }
  | { type: "error"; [key: string]: unknown };

/** Hooks the route's answer phase forwards into the conversation engine. */
export type StreamAnswerHooks = {
  onDelta: (delta: string) => void;
  onToolRound: (tools: string[]) => void;
};

/** What a route's answer phase returns: a done payload, or an error with a status. */
export type AnswerPhaseResult<P> = { done: P } | { error: Record<string, unknown>; status: number };

/** The slice of Fish `speak()` the pipeline needs. */
export type PhraseSpeaker = (text: string, signal?: AbortSignal) => Promise<PhraseResult>;

export type PhraseResult = { ok: true; audio: Uint8Array; contentType: string } | { ok: false; message: string };

/** TTS workers in flight. Two: enough to overlap, few enough for a free-tier rate limit. */
const MAX_TTS_WORKERS = 2;

export type StreamAnswerOptions<P extends { ended?: boolean }> = {
  /** Serialises one event as one newline-terminated JSON line. Must never throw. */
  emit: (event: CallStreamEvent) => void;
  /** The route's answer phase, run with streaming hooks attached. */
  runAnswer: (hooks: StreamAnswerHooks) => Promise<AnswerPhaseResult<P>>;
  /**
   * Synthesises one phrase, or null when no speech provider is configured — then the
   * pipeline emits no audio events at all and the done payload carries the honest
   * "why there is no audio" reason from `voiceWhenNoAudio`.
   */
  speakPhrase: PhraseSpeaker | null;
  /** The voice field for a turn with no audio (unconfigured, or every phrase failed). */
  voiceWhenNoAudio: { generated: false; reason: string };
  signal?: AbortSignal;
};

type QueuedPhrase = { seq: number; text: string; cancelled: boolean };

export async function streamAnswerPhase<P extends { ended?: boolean }>(
  options: StreamAnswerOptions<P>,
): Promise<AnswerPhaseResult<P>> {
  const { emit, runAnswer, speakPhrase, voiceWhenNoAudio, signal } = options;

  const buffer = new SentenceBuffer();
  /** Text held back because the round started looking like tool JSON. */
  let heldDeltas: string[] = [];
  let roundText = "";

  const queue: QueuedPhrase[] = [];
  const inFlight = new Set<AbortController>();
  /** Completed jobs by phrase sequence, waiting for their turn to be emitted. */
  const completed = new Map<number, PhraseResult | "dropped">();
  let emitSeq = 0;
  let chunkSeq = 0;
  let chunks = 0;
  let audioFailures = 0;
  let firstAudioError: string | null = null;
  let announcedAudio = false;
  let nextSeq = 0;
  let running = 0;

  const aborted = () => Boolean(signal?.aborted);

  const emitChunkInOrder = () => {
    while (completed.has(emitSeq)) {
      const result = completed.get(emitSeq)!;
      completed.delete(emitSeq);
      emitSeq += 1;
      if (result === "dropped") continue;
      if (result.ok) {
        chunks += 1;
        emit({
          type: "audio_chunk",
          sequence: chunkSeq,
          audioBase64: Buffer.from(result.audio).toString("base64"),
          contentType: result.contentType,
        });
        chunkSeq += 1;
      } else {
        audioFailures += 1;
        // One honest report per turn: a dead provider is stated once, not forty times.
        if (firstAudioError === null) {
          firstAudioError = result.message;
          emit({ type: "audio_error", reason: result.message });
        }
      }
    }
  };

  const pump = () => {
    if (aborted() || !speakPhrase) return;
    while (running < MAX_TTS_WORKERS && queue.length > 0) {
      const job = queue.shift()!;
      if (job.cancelled) {
        completed.set(job.seq, "dropped");
        emitChunkInOrder();
        continue;
      }
      running += 1;
      const controller = new AbortController();
      inFlight.add(controller);
      const onOuterAbort = () => controller.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      void (async () => {
        let result: PhraseResult;
        try {
          result = await speakPhrase(job.text, controller.signal);
        } catch (error) {
          result = { ok: false, message: error instanceof Error ? error.message : "Speech generation failed." };
        } finally {
          running -= 1;
          inFlight.delete(controller);
          signal?.removeEventListener("abort", onOuterAbort);
        }
        if (job.cancelled || aborted()) {
          completed.set(job.seq, "dropped");
        } else {
          completed.set(job.seq, result);
        }
        emitChunkInOrder();
        pump();
      })();
    }
  };

  const enqueue = (text: string) => {
    if (!speakPhrase || aborted()) return;
    const job: QueuedPhrase = { seq: nextSeq++, text, cancelled: false };
    queue.push(job);
    if (!announcedAudio) {
      announcedAudio = true;
      emit({ type: "status", state: "generating_audio" });
    }
    pump();
  };

  const feed = (delta: string) => {
    if (aborted()) return;
    // Provisional transcript text, exactly like chat: a later `tool` event drops it
    // and the terminal `done` reply replaces it.
    emit({ type: "delta", text: delta });
    roundText += delta;
    if (roundText.includes("{")) {
      // Provisional from here: hold it back. If the round resolves as prose (a brace
      // inside an otherwise normal answer), the hold is released when the answer lands;
      // if it resolves as tools, the hold is discarded with everything else.
      heldDeltas.push(delta);
      return;
    }
    for (const phrase of buffer.push(delta)) enqueue(phrase);
  };

  const dropHeldWork = () => {
    buffer.clear();
    heldDeltas = [];
    for (const job of queue) job.cancelled = true;
    queue.length = 0;
    for (const controller of inFlight) controller.abort();
    roundText = "";
  };

  emit({ type: "status", state: "thinking" });

  let outcome: AnswerPhaseResult<P>;
  try {
    outcome = await runAnswer({
      onDelta: feed,
      onToolRound: (tools) => {
        if (aborted()) return;
        // Everything this round produced so far is discarded: tool JSON must never be
        // spoken, and a preamble sentence must not survive to contradict the tool result.
        dropHeldWork();
        emit({ type: "tool", tools });
      },
    });
  } catch (error) {
    outcome = {
      error: { error: error instanceof Error ? error.message.slice(0, 300) : "Zenitsu could not answer." },
      status: 502,
    };
  }

  if (aborted()) return outcome;

  // The answer is complete: release anything held (a final round containing braces is
  // prose, not a tool call — tool rounds already returned to the loop), flush the
  // buffer so the last sentence is not lost, then let every queued phrase finish.
  if (heldDeltas.length > 0) {
    const released = heldDeltas.join("");
    heldDeltas = [];
    for (const phrase of buffer.push(released)) enqueue(phrase);
  }
  const tail = buffer.flush();
  if (tail) enqueue(tail);

  await drain();

  if (aborted()) return outcome;

  if ("error" in outcome) {
    emit({ type: "error", ...outcome.error, status: outcome.status });
    return outcome;
  }

  const payload: Record<string, unknown> = { ...outcome.done };
  if (!payload.ended) {
    payload.voice = speakPhrase
      ? chunks > 0
        ? { generated: true, streamed: true, chunks }
        : audioFailures > 0 && firstAudioError
          ? { generated: false, reason: firstAudioError }
          : voiceWhenNoAudio
      : voiceWhenNoAudio;
  }
  if (speakPhrase) emit({ type: "audio_done", chunks });
  emit({ type: "status", state: "completed" });
  emit({ type: "done", ...payload });
  return outcome;

  /** Waits until every phrase has been dispatched and emitted (or dropped). */
  async function drain(): Promise<void> {
    if (!speakPhrase) return;
    for (;;) {
      if (aborted()) return;
      if (queue.length === 0 && running === 0 && completed.size === 0) return;
      pump();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}
