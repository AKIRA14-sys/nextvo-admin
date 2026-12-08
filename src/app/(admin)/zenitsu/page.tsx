"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CornerDownLeft, Loader2, ShieldAlert, Sparkles, Volume2, VolumeX } from "lucide-react";

type Turn = {
  role: "user" | "assistant";
  content: string;
  /* Shown under the reply so the owner can tell which engine answered and how much of it
     was read from the database rather than written by the model. */
  meta?: string;
  failed?: boolean;
};

type ToolResult = { tool: string; data_available: boolean; note?: string; read_at?: string };

const SUGGESTIONS = [
  "How did today go?",
  "What orders need attention?",
  "What is running low on stock?",
  "Which products earn the most?",
];

/** Tools named in plain language, because "orders_needing_attention" is not english. */
const TOOL_LABELS: Record<string, string> = {
  revenue_summary: "revenue",
  order_status_breakdown: "order statuses",
  customer_registrations: "customer signups",
  low_stock_products: "stock levels",
  top_products: "product sales",
  orders_needing_attention: "orders needing attention",
  request_approval: "an approval request",
};

function describeTools(results: ToolResult[] | undefined): string | undefined {
  if (!results?.length) return undefined;
  const read = results.filter((entry) => entry.data_available);
  const failed = results.filter((entry) => !entry.data_available);
  const parts: string[] = [];
  if (read.length)
    parts.push(`Read ${read.map((entry) => TOOL_LABELS[entry.tool] ?? entry.tool).join(", ")} from the store`);
  if (failed.length) {
    parts.push(`${failed.map((entry) => TOOL_LABELS[entry.tool] ?? entry.tool).join(", ")} unavailable`);
  }
  return parts.join(" · ");
}

export default function ZenitsuPage() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [speaking, setSpeaking] = useState<number | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [turns, sending]);

  const send = useCallback(
    async (text: string) => {
      const message = text.trim();
      if (!message || sending) return;

      // History is the transcript before this message; the route caps it again server-side.
      const history = turns
        .filter((turn) => !turn.failed)
        .slice(-8)
        .map((turn) => ({ role: turn.role, content: turn.content }));

      setTurns((current) => [...current, { role: "user", content: message }]);
      setInput("");
      setSending(true);
      setError(null);

      try {
        const response = await fetch("/api/zenitsu/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message, conversation_id: conversationId, history }),
        });
        const payload = (await response.json().catch(() => ({}))) as {
          reply?: string;
          error?: string;
          provider?: string;
          model?: string;
          conversation_id?: string;
          tool_results?: ToolResult[];
        };

        if (payload.conversation_id) setConversationId(payload.conversation_id);

        if (!response.ok || !payload.reply) {
          setError(payload.error || "Zenitsu could not answer that. Nothing was changed.");
          setTurns((current) => [
            ...current,
            { role: "assistant", content: payload.error || "No answer came back.", failed: true },
          ]);
          return;
        }

        const tools = describeTools(payload.tool_results);
        setTurns((current) => [
          ...current,
          {
            role: "assistant",
            content: payload.reply as string,
            meta: [tools, payload.model ? `answered by ${payload.model}` : null].filter(Boolean).join(" · "),
          },
        ]);
      } catch {
        setError("Could not reach the server. Check your connection and try again.");
        setTurns((current) => [
          ...current,
          { role: "assistant", content: "I could not reach the server.", failed: true },
        ]);
      } finally {
        setSending(false);
        inputRef.current?.focus();
      }
    },
    [conversationId, sending, turns],
  );

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send(input);
    }
  }

  /**
   * Reads a reply aloud.
   *
   * A browser may block audio that was not triggered by a gesture, so the request is
   * started by the click and the blob is played immediately. If the provider has no voice
   * configured the route says so and this shows the reason rather than failing silently.
   */
  async function speakTurn(index: number, text: string) {
    if (speaking !== null) return;
    setSpeaking(index);
    setVoiceError(null);
    try {
      const response = await fetch("/api/zenitsu/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        setVoiceError(payload.error || "Audio could not be generated.");
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch {
      setVoiceError("Audio could not be played in this browser.");
    } finally {
      setSpeaking(null);
    }
  }

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">STORE INTELLIGENCE</div>
          <h1>Zenitsu</h1>
          <p>
            Answers come from your own records, read live. If a record cannot be read, he says so instead of guessing a
            number. He can prepare money actions but never carries them out.
          </p>
        </div>
        {conversationId && (
          <button
            className="button ghost"
            onClick={() => {
              setTurns([]);
              setConversationId(null);
              setError(null);
            }}
          >
            New conversation
          </button>
        )}
      </div>

      <div
        ref={scrollRef}
        style={{
          border: "1px solid var(--line)",
          borderRadius: 16,
          background: "var(--panel)",
          minHeight: 380,
          maxHeight: "58vh",
          overflowY: "auto",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        {turns.length === 0 && (
          <div className="empty-state" style={{ margin: "auto", textAlign: "center" }}>
            <div className="empty-icon">
              <Sparkles size={20} />
            </div>
            <strong>Ask about the store</strong>
            <p>Zenitsu reads your orders, payments, stock and customers directly. Nothing is sent to him by hand.</p>
            <div className="pill-row" style={{ justifyContent: "center", marginTop: 14, flexWrap: "wrap" }}>
              {SUGGESTIONS.map((suggestion) => (
                <button key={suggestion} className="pill" onClick={() => void send(suggestion)} disabled={sending}>
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        )}

        {turns.map((turn, index) => (
          <div
            key={index}
            style={{
              alignSelf: turn.role === "user" ? "flex-end" : "flex-start",
              maxWidth: "86%",
              background: turn.role === "user" ? "var(--accent, #4b7dff)" : turn.failed ? "#2a1f22" : "#151b2b",
              color: turn.role === "user" ? "#fff" : turn.failed ? "#ffb3bd" : "inherit",
              padding: "11px 14px",
              borderRadius: 14,
              whiteSpace: "pre-wrap",
              lineHeight: 1.55,
              fontSize: 14,
            }}
          >
            {turn.content}
            {turn.role === "assistant" && !turn.failed && (
              <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  onClick={() => void speakTurn(index, turn.content)}
                  disabled={speaking !== null}
                  title="Read this aloud"
                  style={{
                    background: "transparent",
                    border: "1px solid rgba(255,255,255,0.16)",
                    borderRadius: 8,
                    color: "inherit",
                    cursor: "pointer",
                    padding: "3px 8px",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 11.5,
                    opacity: 0.75,
                  }}
                >
                  {speaking === index ? <Loader2 size={12} className="spin" /> : <Volume2 size={12} />}
                  {speaking === index ? "Speaking" : "Listen"}
                </button>
              </div>
            )}
            {turn.meta && (
              <div style={{ marginTop: 8, fontSize: 11.5, opacity: 0.6, whiteSpace: "normal" }}>{turn.meta}</div>
            )}
          </div>
        ))}

        {sending && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", opacity: 0.7, fontSize: 13.5 }}>
            <Loader2 size={15} className="spin" /> Reading your records…
          </div>
        )}
      </div>

      {error && (
        <div className="notice error" style={{ marginTop: 14 }}>
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      )}

      {voiceError && (
        <div className="notice warn" style={{ marginTop: 14 }} role="status">
          <VolumeX size={16} />
          <div>{voiceError} The written reply above is unaffected.</div>
        </div>
      )}

      <div style={{ display: "flex", gap: 10, marginTop: 14, alignItems: "flex-end" }}>
        <textarea
          ref={inputRef}
          className="input"
          rows={2}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Ask Zenitsu anything about the store…"
          maxLength={2000}
          style={{ resize: "none", flex: 1, paddingTop: 11 }}
          disabled={sending}
        />
        <button className="button primary" onClick={() => void send(input)} disabled={sending || !input.trim()}>
          {sending ? <Loader2 size={16} className="spin" /> : <CornerDownLeft size={16} />} Send
        </button>
      </div>

      <div className="notice" style={{ marginTop: 14 }}>
        <ShieldAlert size={16} />
        <div>
          <b>Approval required.</b> Purchases, refunds, payments, commitments, price changes and publishing are never
          carried out from this box. Zenitsu can only file a request for you to decide.
        </div>
      </div>
    </>
  );
}
