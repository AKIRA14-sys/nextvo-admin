"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Brain,
  Check,
  Copy,
  CornerDownLeft,
  Download,
  History,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import CallConsole from "@/components/zenitsu/CallConsole";

/**
 * Zenitsu chat with permanent history.
 *
 * The important difference from the previous version: the transcript is not React state.
 * It is loaded from the database whenever a conversation is opened, and the chat endpoint
 * reads its own history server-side. A page reload now costs nothing, because nothing was
 * ever only in the browser.
 */

type Turn = {
  id?: number;
  role: "user" | "assistant";
  content: string;
  meta?: string;
  failed?: boolean;
  /** Set when the owner pressed Stop: incomplete on purpose, not a failure. */
  stopped?: boolean;
  /**
   * The uuid this user message was sent with, kept on the bubble so a retry of the
   * same send reuses it — the server deduplicates on it. Never populated from
   * history: re-asking an old message is a deliberate new question with a new key.
   */
  clientMessageId?: string;
};

type ToolResult = { tool: string; data_available: boolean; note?: string; read_at?: string };

type ConversationSummary = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  message_count: number;
  archived_at: string | null;
  snippet: string | null;
};

type Memory = {
  id: string;
  kind: "preference" | "decision" | "pending_task" | "business_note";
  content: string;
  confidence: number;
  created_at: string;
};

const SUGGESTIONS = [
  "How did today go?",
  "What orders need attention?",
  "What is running low on stock?",
  "Which products earn the most?",
];

const TOOL_LABELS: Record<string, string> = {
  revenue_summary: "revenue",
  order_status_breakdown: "order statuses",
  customer_registrations: "customer signups",
  low_stock_products: "stock levels",
  top_products: "product sales",
  orders_needing_attention: "orders needing attention",
  request_approval: "an approval request",
  // Supplier intelligence and web research.
  search_web_products: "a web search",
  research_product_market: "market research",
  discover_supplier_products: "supplier listings",
  crawl_ebizan_products: "Ebizan listings",
  search_international_suppliers: "international suppliers",
  match_researched_products: "supplier matches",
  compare_supplier_prices: "price comparisons",
  get_supplier_product_details: "a supplier listing",
  prepare_product_import: "an import review candidate",
  get_product_import_reviews: "the import review queue",
  get_crawler_status: "crawler activity",
};

const MEMORY_LABELS: Record<Memory["kind"], string> = {
  preference: "Preference",
  decision: "Decision",
  pending_task: "Unfinished",
  business_note: "Note",
};

function describeTools(results: ToolResult[] | undefined): string | undefined {
  if (!results?.length) return undefined;
  const read = results.filter((entry) => entry.data_available);
  const failed = results.filter((entry) => !entry.data_available);
  const parts: string[] = [];
  if (read.length) parts.push(`Read ${read.map((entry) => TOOL_LABELS[entry.tool] ?? entry.tool).join(", ")}`);
  if (failed.length)
    parts.push(`${failed.map((entry) => TOOL_LABELS[entry.tool] ?? entry.tool).join(", ")} unavailable`);
  return parts.join(" · ");
}

function relativeTime(iso: string | null): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  const diff = Date.now() - then;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString("en-NG", { day: "numeric", month: "short" });
}

export default function ZenitsuPage() {
  // Transcript of the open conversation, loaded from the database.
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  // The in-flight answer's abort handle: Stop cancels the stream on this screen.
  const abortRef = useRef<AbortController | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [conversationTitle, setConversationTitle] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [speaking, setSpeaking] = useState<number | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  /**
   * Which engine actually spoke the last Listen: Fish Audio (server TTS), the browser's
   * own speech synthesis (fallback when Fish is unconfigured or fails), or "text" when
   * neither is available. Shown to the owner so the voice is never a mystery.
   */
  const [voiceEngine, setVoiceEngine] = useState<"fish" | "browser" | "text" | null>(null);
  // The model that actually answered the last turn, with fallback/skip context.
  const [modelIndicator, setModelIndicator] = useState<string | null>(null);

  // History panel.
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [searchDebounced, setSearchDebounced] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [storageMissing, setStorageMissing] = useState(false);

  // Memory panel.
  const [memories, setMemories] = useState<Memory[]>([]);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryText, setMemoryText] = useState("");
  const [memoryKind, setMemoryKind] = useState<Memory["kind"]>("preference");
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [turns, sending]);

  // Debounce search so typing does not fire a query per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setSearchDebounced(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const loadHistory = useCallback(async (options: { archived: boolean; search: string }) => {
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams({
        archived: String(options.archived),
        limit: "50",
      });
      if (options.search.trim()) params.set("q", options.search.trim());
      const response = await fetch(`/api/zenitsu/conversations?${params.toString()}`);
      const payload = (await response.json().catch(() => ({}))) as {
        conversations?: ConversationSummary[];
        error?: string;
      };
      if (!response.ok) {
        if (response.status === 503) setStorageMissing(true);
        throw new Error(payload.error || "Could not load history.");
      }
      setStorageMissing(false);
      setConversations(payload.conversations ?? []);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load history.");
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory({ archived: showArchived, search: searchDebounced });
  }, [loadHistory, showArchived, searchDebounced]);

  const loadMemories = useCallback(async () => {
    try {
      const response = await fetch("/api/zenitsu/memories");
      const payload = (await response.json().catch(() => ({}))) as { memories?: Memory[] };
      if (response.ok) setMemories(payload.memories ?? []);
    } catch {
      // Memory is an enhancement; a failure here must not break the chat.
    }
  }, []);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories]);

  /** Opens a conversation and loads its most recent messages from the database. */
  const openConversation = useCallback(async (id: string) => {
    setConversationId(id);
    setError(null);
    setVoiceError(null);
    setTurns([]);
    setHasOlder(false);
    setHistoryOpen(false);
    try {
      const response = await fetch(`/api/zenitsu/conversations/${id}?limit=40`);
      const payload = (await response.json().catch(() => ({}))) as {
        conversation?: { title: string };
        messages?: Array<{ id: number; role: "user" | "assistant"; content: string; provider: string | null }>;
        has_more?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error || "Could not open that conversation.");
      setConversationTitle(payload.conversation?.title ?? "");
      setTurns(
        (payload.messages ?? []).map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          failed: message.role === "assistant" && !message.provider,
        })),
      );
      setHasOlder(Boolean(payload.has_more));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not open that conversation.");
    }
  }, []);

  /** Pages backwards through a long conversation. */
  async function loadOlder() {
    if (!conversationId || loadingOlder || turns.length === 0) return;
    const oldestId = turns.find((turn) => turn.id !== undefined)?.id;
    if (oldestId === undefined) return;
    setLoadingOlder(true);
    try {
      const response = await fetch(`/api/zenitsu/conversations/${conversationId}?limit=40&before=${oldestId}`);
      const payload = (await response.json().catch(() => ({}))) as {
        messages?: Array<{ id: number; role: "user" | "assistant"; content: string; provider: string | null }>;
        has_more?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error || "Could not load older messages.");
      const older = (payload.messages ?? []).map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        failed: message.role === "assistant" && !message.provider,
      }));
      setTurns((current) => [...older, ...current]);
      setHasOlder(Boolean(payload.has_more));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load older messages.");
    } finally {
      setLoadingOlder(false);
    }
  }

  const send = useCallback(
    async (text: string, options?: { keepUser?: boolean; clientMessageId?: string }) => {
      const message = text.trim();
      if (!message || sending) return;

      // One uuid per logical send, generated here and reused verbatim by a retry —
      // the server deduplicates on it, so a request that already reached the server
      // replays its stored answer instead of storing the message a second time.
      const clientMessageId = options?.clientMessageId ?? crypto.randomUUID();

      // The optimistic user bubble has no id; it is replaced on reload by the stored row.
      // A retry keeps the existing bubble — the message was already sent once.
      if (!options?.keepUser) setTurns((current) => [...current, { role: "user", content: message, clientMessageId }]);
      if (!options?.keepUser) setInput("");
      setSending(true);
      setError(null);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        // No history is sent. The server reads it from the database.
        //
        // `stream: true` asks for NDJSON events instead of one JSON object. Same
        // endpoint, same rules, same persistence — the answer simply arrives while it
        // is being written. `done` is authoritative: whatever was streamed is replaced
        // by it, so a retried provider attempt can never leave duplicated text behind.
        const response = await fetch("/api/zenitsu/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message,
            conversation_id: conversationId,
            stream: true,
            client_message_id: clientMessageId,
          }),
          signal: controller.signal,
        });

        const isStream =
          response.ok && Boolean(response.body) && (response.headers.get("content-type") ?? "").includes("ndjson");

        if (isStream && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let provisional = "";

          // Replaces the most recent assistant bubble — the provisional one. Never an
          // index: React may run state updaters more than once.
          const paintAssistant = (content: string) =>
            setTurns((current) => {
              const next = [...current];
              for (let index = next.length - 1; index >= 0; index -= 1) {
                if (next[index].role === "assistant") {
                  next[index] = { ...next[index], content };
                  break;
                }
              }
              return next;
            });

          // Reserve the bubble before the first byte arrives, so text has somewhere to go.
          setTurns((current) => [...current, { role: "assistant", content: "" }]);

          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const event = JSON.parse(line) as {
                type?: string;
                text?: string;
                tools?: string[];
                reply?: string;
                conversation_id?: string;
                model?: string;
                provider?: string;
                fallbackUsed?: boolean;
                requested?: { used?: boolean; reason?: string } | null;
                tool_results?: ToolResult[];
                error?: string;
              };

              if (event.type === "delta" && typeof event.text === "string") {
                provisional += event.text;
                paintAssistant(provisional);
              } else if (event.type === "tool") {
                // The round was a tool call, not prose: drop what was streamed.
                provisional = "";
                paintAssistant("");
              } else if (event.type === "done") {
                if (event.conversation_id) setConversationId(event.conversation_id);
                const tools = describeTools(event.tool_results);
                const finalText = event.reply ?? "";
                setModelIndicator(
                  [
                    `Zenitsu is currently using: ${
                      [event.provider, event.model].filter(Boolean).join(" — ") || event.model || "the default model"
                    }`,
                    event.fallbackUsed ? "fallback used" : null,
                    event.requested && !event.requested.used
                      ? `your saved model was not used: ${event.requested.reason ?? "it is not eligible for this task"}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                );
                setTurns((current) => {
                  const next = [...current];
                  for (let index = next.length - 1; index >= 0; index -= 1) {
                    if (next[index].role === "assistant") {
                      next[index] = {
                        ...next[index],
                        content: finalText,
                        meta: [tools, event.model ? `answered by ${event.model}` : null].filter(Boolean).join(" · "),
                      };
                      break;
                    }
                  }
                  return next;
                });
                void loadHistory({ archived: showArchived, search: searchDebounced });
                return;
              } else if (event.type === "error") {
                setError(event.error || "Zenitsu could not answer that. Nothing was changed.");
                setTurns((current) => {
                  const next = [...current];
                  for (let index = next.length - 1; index >= 0; index -= 1) {
                    if (next[index].role === "assistant") {
                      next[index] = {
                        ...next[index],
                        content: event.error || "No answer came back.",
                        failed: true,
                      };
                      break;
                    }
                  }
                  return next;
                });
                return;
              }
            }
          }

          // An owner Stop is not a failure: keep whatever text arrived and label it.
          if (controller.signal.aborted) {
            setTurns((current) => {
              const next = [...current];
              for (let index = next.length - 1; index >= 0; index -= 1) {
                if (next[index].role === "assistant") {
                  next[index] = {
                    ...next[index],
                    content: next[index].content || "Stopped before an answer arrived.",
                    stopped: true,
                    meta: "Stopped by you.",
                  };
                  break;
                }
              }
              return next;
            });
            return;
          }

          // The stream ended without a terminal event: say so rather than leaving an
          // empty bubble on screen.
          setError("The answer stopped part-way through. Nothing was changed.");
          setTurns((current) => {
            const next = [...current];
            for (let index = next.length - 1; index >= 0; index -= 1) {
              if (next[index].role === "assistant" && !next[index].content) {
                next[index] = { ...next[index], content: "The answer stopped part-way through.", failed: true };
                break;
              }
            }
            return next;
          });
          return;
        }

        // Non-stream fallback: a proxy that stripped the stream, or an error body.
        const payload = (await response.json().catch(() => ({}))) as {
          reply?: string;
          error?: string;
          model?: string;
          provider?: string;
          fallbackUsed?: boolean;
          requested?: { used?: boolean; reason?: string } | null;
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
        setModelIndicator(
          [
            `Zenitsu is currently using: ${
              [payload.provider, payload.model].filter(Boolean).join(" — ") || payload.model || "the default model"
            }`,
            payload.fallbackUsed ? "fallback used" : null,
            payload.requested && !payload.requested.used
              ? `your saved model was not used: ${payload.requested.reason ?? "it is not eligible for this task"}`
              : null,
          ]
            .filter(Boolean)
            .join(" · "),
        );
        setTurns((current) => [
          ...current,
          {
            role: "assistant",
            content: payload.reply as string,
            meta: [tools, payload.model ? `answered by ${payload.model}` : null].filter(Boolean).join(" · "),
          },
        ]);
        // Refresh the list so titles and ordering reflect the new message.
        void loadHistory({ archived: showArchived, search: searchDebounced });
      } catch (caught) {
        const aborted = caught instanceof DOMException && caught.name === "AbortError";
        if (aborted) {
          // Owner pressed Stop: keep the partial answer, never call it a server failure.
          setTurns((current) => {
            const next = [...current];
            for (let index = next.length - 1; index >= 0; index -= 1) {
              if (next[index].role === "assistant") {
                next[index] = {
                  ...next[index],
                  content: next[index].content || "Stopped before an answer arrived.",
                  stopped: true,
                  meta: "Stopped by you.",
                };
                break;
              }
            }
            return next;
          });
        } else {
          setError("Could not reach the server. Check your connection and try again.");
          setTurns((current) => [
            ...current,
            { role: "assistant", content: "I could not reach the server.", failed: true },
          ]);
        }
      } finally {
        abortRef.current = null;
        setSending(false);
        inputRef.current?.focus();
      }
    },
    [conversationId, sending, loadHistory, showArchived, searchDebounced],
  );

  /**
   * Re-asks the last user message after a failed or stopped answer. The user bubble is
   * kept exactly once — a retry must never look like the owner typed the same thing
   * twice — and the broken assistant bubble is dropped before the new attempt.
   */
  const retryLast = useCallback(() => {
    if (sending) return;
    const lastUserIndex = (() => {
      for (let i = turns.length - 1; i >= 0; i -= 1) if (turns[i].role === "user") return i;
      return -1;
    })();
    if (lastUserIndex === -1) return;
    const lastUser = turns[lastUserIndex];

    // Reuse the send's key only when that send never completed: the server then
    // replays its stored answer instead of paying for a second one. "Ask that again"
    // on a finished exchange is a deliberate new question and gets a fresh key.
    const completed = turns
      .slice(lastUserIndex + 1)
      .some((turn) => turn.role === "assistant" && !turn.failed && !turn.stopped);

    setTurns((current) => {
      const next = [...current];
      while (next.length > 0) {
        const last = next[next.length - 1];
        if (last.role === "assistant" && (last.failed || last.stopped)) next.pop();
        else break;
      }
      return next;
    });
    void send(lastUser.content, {
      keepUser: true,
      clientMessageId: completed ? undefined : lastUser.clientMessageId,
    });
  }, [turns, sending, send]);

  function startNew() {
    setConversationId(null);
    setConversationTitle("");
    setTurns([]);
    setError(null);
    setVoiceError(null);
    setInput("");
    setHistoryOpen(false);
    inputRef.current?.focus();
  }

  /** Renames in the database, not locally, so the list and the title survive a reload. */
  async function commitRename(id: string) {
    const title = renameValue.trim();
    if (!title) {
      setRenaming(null);
      return;
    }
    setBusyId(id);
    try {
      const response = await fetch(`/api/zenitsu/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || "Could not rename that conversation.");
      }
      if (id === conversationId) setConversationTitle(title);
      setRenaming(null);
      await loadHistory({ archived: showArchived, search: searchDebounced });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not rename that conversation.");
    } finally {
      setBusyId(null);
    }
  }

  /** Archive or restore. Nothing is deleted either way. */
  async function setArchived(id: string, archived: boolean) {
    setBusyId(id);
    try {
      const response = await fetch(`/api/zenitsu/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || "Could not update that conversation.");
      }
      // An archived conversation should not stay open in the reading pane, but it is not
      // cleared either: the owner can still read it until they choose another.
      await loadHistory({ archived: showArchived, search: searchDebounced });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not update that conversation.");
    } finally {
      setBusyId(null);
    }
  }

  async function saveMemory() {
    const content = memoryText.trim();
    if (!content || memorySaving) return;
    setMemorySaving(true);
    setMemoryError(null);
    try {
      const response = await fetch("/api/zenitsu/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: memoryKind, content, conversation_id: conversationId }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || "Could not save that memory.");
      }
      setMemoryText("");
      await loadMemories();
    } catch (caught) {
      setMemoryError(caught instanceof Error ? caught.message : "Could not save that memory.");
    } finally {
      setMemorySaving(false);
    }
  }

  /**
   * Speaks one reply, preferring Fish Audio and falling back to the browser's own
   * speech synthesis — then to text only. Whatever happened, the engine is named on
   * screen: the owner must never wonder which voice (or whether any) is speaking.
   */
  async function speakTurn(index: number, text: string) {
    if (speaking !== null) return;
    setSpeaking(index);
    setVoiceError(null);

    const speakInBrowser = (): boolean => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "en-NG";
      utterance.rate = 1;
      window.speechSynthesis.speak(utterance);
      setVoiceEngine("browser");
      return true;
    };

    try {
      const response = await fetch("/api/zenitsu/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (response.ok) {
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.onended = () => URL.revokeObjectURL(url);
        await audio.play();
        setVoiceEngine("fish");
        return;
      }
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      // Fish refused (no key, provider error, oversized) — try the browser before giving up.
      if (speakInBrowser()) {
        setVoiceError(
          `${payload.error || "Fish Audio is unavailable."} Read aloud with the browser voice instead — the written reply is unaffected.`,
        );
        return;
      }
      setVoiceEngine("text");
      setVoiceError(
        `${payload.error || "Audio could not be generated."} No browser voice is available either — use the written reply above.`,
      );
    } catch {
      if (speakInBrowser()) {
        setVoiceError("Fish Audio could not be reached. Read aloud with the browser voice instead.");
        return;
      }
      setVoiceEngine("text");
      setVoiceError("Audio could not be played in this browser, and no browser voice is available.");
    } finally {
      setSpeaking(null);
    }
  }

  const voiceEngineLabel =
    voiceEngine === "fish"
      ? "Fish Audio"
      : voiceEngine === "browser"
        ? "Browser voice"
        : voiceEngine === "text"
          ? "Text only"
          : null;

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send(input);
    }
  }

  const historyList = (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, minHeight: 0 }}>
      <button className="button primary" onClick={startNew} style={{ justifyContent: "center" }}>
        <Plus size={15} /> New conversation
      </button>

      <div style={{ position: "relative" }}>
        <Search size={14} style={{ position: "absolute", left: 10, top: 11, opacity: 0.5 }} />
        <input
          className="input"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search conversations…"
          style={{ paddingLeft: 31 }}
        />
      </div>

      <div className="pill-row" style={{ gap: 6 }}>
        <button
          className={showArchived ? "pill" : "pill active"}
          onClick={() => setShowArchived(false)}
          aria-pressed={!showArchived}
        >
          Recent
        </button>
        <button
          className={showArchived ? "pill active" : "pill"}
          onClick={() => setShowArchived(true)}
          aria-pressed={showArchived}
        >
          Archived
        </button>
        <a
          className="pill"
          href="/api/zenitsu/export"
          title="Download every conversation as JSON"
          style={{ marginLeft: "auto" }}
        >
          <Download size={12} /> Backup
        </a>
      </div>

      <div style={{ overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: 4, minHeight: 0 }}>
        {historyLoading ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", opacity: 0.6, fontSize: 13, padding: 8 }}>
            <Loader2 size={14} className="spin" /> Loading…
          </div>
        ) : conversations.length === 0 ? (
          <p style={{ opacity: 0.55, fontSize: 13, padding: "8px 4px", lineHeight: 1.5 }}>
            {searchDebounced
              ? "No conversation matches that search."
              : showArchived
                ? "Nothing archived. Archiving hides a conversation; it never deletes one."
                : "No conversations yet. Ask something to start one."}
          </p>
        ) : (
          conversations.map((conversation) => {
            const active = conversation.id === conversationId;
            return (
              <div
                key={conversation.id}
                style={{
                  borderRadius: 10,
                  padding: "8px 10px",
                  background: active ? "rgba(75,125,255,0.16)" : "transparent",
                  border: active ? "1px solid rgba(75,125,255,0.35)" : "1px solid transparent",
                }}
              >
                {renaming === conversation.id ? (
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="input"
                      value={renameValue}
                      onChange={(event) => setRenameValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void commitRename(conversation.id);
                        if (event.key === "Escape") setRenaming(null);
                      }}
                      autoFocus
                      maxLength={120}
                      style={{ padding: "5px 8px", fontSize: 13 }}
                    />
                    <button
                      className="button small"
                      onClick={() => void commitRename(conversation.id)}
                      disabled={busyId !== null}
                    >
                      <Check size={13} />
                    </button>
                    <button className="button small ghost" onClick={() => setRenaming(null)}>
                      <X size={13} />
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      onClick={() => void openConversation(conversation.id)}
                      style={{
                        background: "transparent",
                        border: 0,
                        padding: 0,
                        textAlign: "left",
                        cursor: "pointer",
                        width: "100%",
                        color: "inherit",
                        font: "inherit",
                      }}
                    >
                      <div style={{ fontSize: 13.5, fontWeight: active ? 600 : 500, lineHeight: 1.35 }}>
                        {conversation.title}
                      </div>
                      <div style={{ fontSize: 11.5, opacity: 0.5, marginTop: 2 }}>
                        {relativeTime(conversation.last_message_at ?? conversation.created_at)} ·{" "}
                        {conversation.message_count} message{conversation.message_count === 1 ? "" : "s"}
                      </div>
                      {conversation.snippet && (
                        <div style={{ fontSize: 11.5, opacity: 0.6, marginTop: 4, lineHeight: 1.4 }}>
                          {conversation.snippet}
                        </div>
                      )}
                    </button>
                    <div style={{ display: "flex", gap: 4, marginTop: 6, opacity: 0.55 }}>
                      <button
                        title="Rename"
                        onClick={() => {
                          setRenaming(conversation.id);
                          setRenameValue(conversation.title);
                        }}
                        style={iconButton}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        title={conversation.archived_at ? "Restore" : "Archive"}
                        onClick={() => void setArchived(conversation.id, !conversation.archived_at)}
                        disabled={busyId !== null}
                        style={iconButton}
                      >
                        {conversation.archived_at ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                      </button>
                      <a
                        title="Export this conversation"
                        href={`/api/zenitsu/conversations/${conversation.id}/export`}
                        style={iconButton}
                      >
                        <Download size={12} />
                      </a>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );

  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">STORE INTELLIGENCE</div>
          <h1>{conversationTitle || "Zenitsu"}</h1>
          <p>
            Answers come from your own records, read live. Conversations are saved permanently, so you can leave and
            come back to any of them.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="button ghost" onClick={() => setMemoryOpen((open) => !open)} aria-expanded={memoryOpen}>
            <Brain size={15} /> Memory{memories.length ? ` (${memories.length})` : ""}
          </button>
          <button className="button ghost" onClick={() => setHistoryOpen((open) => !open)} aria-expanded={historyOpen}>
            <History size={15} /> History
          </button>
        </div>
      </div>

      {storageMissing && (
        <div className="notice warn" style={{ marginBottom: 14 }}>
          <AlertTriangle size={16} />
          <div>
            Conversation history is not set up yet. Apply{" "}
            <code>supabase/migrations/20261207090000_nextvo_zenitsu_history_memory.sql</code>. Chat still works; history
            will not be listed or reopened until it is applied.
          </div>
        </div>
      )}

      {memoryOpen && (
        <section className="card" style={{ marginBottom: 14, padding: 16 }}>
          <div className="section-title" style={{ marginBottom: 10 }}>
            <h2 style={{ fontSize: 15 }}>What Zenitsu remembers</h2>
            <Brain size={16} color="#76a2ff" />
          </div>
          <p style={{ fontSize: 12.5, opacity: 0.65, marginTop: 0, lineHeight: 1.5 }}>
            Only what you record here. Nothing is inferred by the model, and a memory is never treated as a business
            figure.
          </p>

          {memories.length > 0 && (
            <div style={{ display: "grid", gap: 6, marginBottom: 12 }}>
              {memories.map((memory) => (
                <div
                  key={memory.id}
                  style={{
                    display: "flex",
                    gap: 10,
                    alignItems: "flex-start",
                    fontSize: 13,
                    padding: "7px 10px",
                    borderRadius: 8,
                    background: "rgba(255,255,255,0.03)",
                  }}
                >
                  <span className="pill" style={{ flexShrink: 0, fontSize: 10.5 }}>
                    {MEMORY_LABELS[memory.kind]}
                  </span>
                  <span style={{ lineHeight: 1.45 }}>{memory.content}</span>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select
              className="input"
              value={memoryKind}
              onChange={(event) => setMemoryKind(event.target.value as Memory["kind"])}
              style={{ width: 150 }}
            >
              <option value="preference">Preference</option>
              <option value="decision">Decision</option>
              <option value="pending_task">Unfinished task</option>
              <option value="business_note">Business note</option>
            </select>
            <input
              className="input"
              value={memoryText}
              onChange={(event) => setMemoryText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void saveMemory();
              }}
              placeholder="e.g. Always quote prices in naira, never dollars"
              maxLength={500}
              style={{ flex: 1, minWidth: 220 }}
            />
            <button className="button" onClick={() => void saveMemory()} disabled={memorySaving || !memoryText.trim()}>
              {memorySaving ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} Remember
            </button>
          </div>
          {memoryError && (
            <p style={{ color: "#ffb3bd", fontSize: 12.5, marginTop: 8, marginBottom: 0 }}>{memoryError}</p>
          )}
        </section>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: historyOpen ? "minmax(240px, 300px) 1fr" : "1fr",
          gap: 16,
          alignItems: "stretch",
        }}
      >
        {historyOpen && (
          <aside
            className="card"
            style={{ padding: 14, display: "flex", flexDirection: "column", maxHeight: "62vh", minHeight: 320 }}
          >
            {historyList}
          </aside>
        )}

        <div style={{ minWidth: 0 }}>
          {/*
            The call console lives on the assistant's own page: logo, name, an explicit
            state, a green button that starts a call and a red one that ends or declines
            it. It never starts on its own — see CallConsole for the full rule.
          */}
          <div style={{ marginBottom: 16 }}>
            <CallConsole />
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
            {hasOlder && (
              <button
                className="button ghost small"
                onClick={() => void loadOlder()}
                disabled={loadingOlder}
                style={{ alignSelf: "center" }}
              >
                {loadingOlder ? <Loader2 size={13} className="spin" /> : <History size={13} />} Load earlier messages
              </button>
            )}

            {turns.length === 0 && (
              <div className="empty-state" style={{ margin: "auto", textAlign: "center" }}>
                <div className="empty-icon">
                  <Sparkles size={20} />
                </div>
                <strong>Ask about the store</strong>
                <p>
                  Zenitsu reads your orders, payments, stock and customers directly. Nothing is sent to him by hand.
                </p>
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
                key={turn.id ?? `local-${index}`}
                style={{
                  alignSelf: turn.role === "user" ? "flex-end" : "flex-start",
                  maxWidth: "86%",
                  background:
                    turn.role === "user"
                      ? "var(--accent, #4b7dff)"
                      : turn.failed
                        ? "#2a1f22"
                        : turn.stopped
                          ? "#241f14"
                          : "#151b2b",
                  color: turn.role === "user" ? "#fff" : turn.failed ? "#ffb3bd" : turn.stopped ? "#ffd9a0" : "inherit",
                  padding: "11px 14px",
                  borderRadius: 14,
                  whiteSpace: "pre-wrap",
                  lineHeight: 1.55,
                  fontSize: 14,
                }}
              >
                {turn.content}
                {turn.role === "assistant" && !turn.failed && !turn.stopped && (
                  <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      onClick={() => void speakTurn(index, turn.content)}
                      disabled={speaking !== null}
                      title="Read this aloud"
                      style={listenButton}
                    >
                      {speaking === index ? <Loader2 size={12} className="spin" /> : <Volume2 size={12} />}
                      {speaking === index ? "Speaking" : "Listen"}
                    </button>
                    {voiceEngineLabel && (
                      <span style={{ fontSize: 11.5, opacity: 0.65 }} title="Engine that spoke the last reply">
                        {voiceEngineLabel}
                      </span>
                    )}
                    <button
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(turn.content)
                          .then(() => {
                            setCopiedIndex(index);
                            window.setTimeout(() => setCopiedIndex(null), 1600);
                          })
                          .catch(() => setError("Could not copy — your browser blocked clipboard access."));
                      }}
                      title="Copy this reply"
                      style={listenButton}
                    >
                      {copiedIndex === index ? <Check size={12} /> : <Copy size={12} />}
                      {copiedIndex === index ? "Copied" : "Copy"}
                    </button>
                  </div>
                )}
                {turn.role === "assistant" && (turn.failed || turn.stopped) && (
                  <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 8 }}>
                    <button onClick={() => retryLast()} disabled={sending} title="Ask that again" style={listenButton}>
                      <RotateCcw size={12} /> Retry
                    </button>
                    {turn.stopped && <span style={{ fontSize: 11.5, opacity: 0.7 }}>Stopped by you.</span>}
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
            <div className="notice error" style={{ marginTop: 14 }} role="alert">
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

          {modelIndicator && (
            <div
              style={{ fontSize: 11.5, opacity: 0.75, marginTop: 12 }}
              title="The model that actually answered the last turn — requested vs actual, with any fallback"
            >
              {modelIndicator}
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
            {sending && (
              <button
                className="button"
                onClick={() => abortRef.current?.abort()}
                title="Stop the answer — the reply so far stays on screen"
              >
                <Square size={15} /> Stop
              </button>
            )}
            <button className="button primary" onClick={() => void send(input)} disabled={sending || !input.trim()}>
              {sending ? <Loader2 size={16} className="spin" /> : <CornerDownLeft size={16} />} Send
            </button>
          </div>

          <div className="notice" style={{ marginTop: 14 }}>
            <ShieldAlert size={16} />
            <div>
              <b>Approval required.</b> Purchases, refunds, payments, commitments, price changes and publishing are
              never carried out from this box. Zenitsu can only file a request for you to decide.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

const iconButton: React.CSSProperties = {
  background: "transparent",
  border: "1px solid rgba(255,255,255,0.12)",
  borderRadius: 6,
  color: "inherit",
  cursor: "pointer",
  padding: "3px 6px",
  display: "inline-flex",
  alignItems: "center",
};

const listenButton: React.CSSProperties = {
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
};
