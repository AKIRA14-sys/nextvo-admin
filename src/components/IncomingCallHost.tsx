"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { Phone, PhoneOff, Volume2 } from "lucide-react";
import { EVENT_CALL_DISCLOSURES } from "@/lib/server/zenitsu/event-calls";

/**
 * The incoming-call overlay.
 *
 * Zenitsu rings here, over whatever page the owner is on. This is mounted once in the admin
 * layout, so a product published while the owner is looking at Orders still rings — the
 * alternative, a call that only works on one screen, is not a call.
 *
 * Four decisions worth stating, because each is a place this could be dishonest:
 *
 * 1. **The microphone is not requested until Answer is pressed.** A dashboard that asks for
 *    a microphone on load, for a call that may never come, is a dashboard people stop
 *    trusting. `getUserMedia` appears only in the answer path.
 *
 * 2. **A ring that expires becomes 'missed'.** The server also sweeps these, and both are
 *    allowed to notice — the RPC tolerates the race. A ring that stops visibly but stays
 *    'ringing' in the database would show up in history as an unanswered call forever.
 *
 * 3. **No sound is claimed that did not play.** Browsers refuse autoplay until the page has
 *    been interacted with, so the tone is attempted and its failure is silent *and* the
 *    screen still rings visually. We do not say "ringing" in a way that implies audio.
 *
 * 4. **Answering transitions into the existing call screen** rather than reimplementing it.
 *    The transcript, muting, the 15-minute cap and the turn engine all live there already.
 */

type RingingCall = {
  id: string;
  status: string;
  ring_reason: string | null;
  opening_message: string | null;
  started_at: string;
  ring_expires_at: string | null;
  product_name: string | null;
};

/** How often the overlay asks whether something is ringing. */
const POLL_MS = 5_000;

/** Simple two-tone ring, synthesised so nothing is fetched and nothing is cached. */
function useRingtone(enabled: boolean) {
  const contextRef = useRef<AudioContext | null>(null);
  const timerRef = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    void contextRef.current?.close().catch(() => undefined);
    contextRef.current = null;
  }, []);

  useEffect(() => {
    if (!enabled) {
      stop();
      return;
    }

    let cancelled = false;

    const ring = () => {
      if (cancelled) return;
      try {
        const Ctor =
          window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) return;
        if (!contextRef.current) contextRef.current = new Ctor();
        const context = contextRef.current;
        if (context.state === "suspended") {
          // Autoplay policy: this rejects until the page has been interacted with. The ring
          // is still visible, so the call is not lost — only the sound is.
          void context.resume().catch(() => undefined);
        }
        const gain = context.createGain();
        gain.gain.value = 0.08;
        gain.connect(context.destination);
        // Two short tones a second apart, like a phone rather than an alarm.
        for (const offset of [0, 0.45]) {
          const oscillator = context.createOscillator();
          oscillator.type = "sine";
          oscillator.frequency.value = 740;
          oscillator.connect(gain);
          oscillator.start(context.currentTime + offset);
          oscillator.stop(context.currentTime + offset + 0.3);
        }
      } catch {
        // No audio available; the visual ring is the fallback and is not an error.
      }
    };

    ring();
    timerRef.current = window.setInterval(ring, 2_400);
    return () => {
      cancelled = true;
      stop();
    };
  }, [enabled, stop]);

  return stop;
}

export function IncomingCallHost() {
  const [call, setCall] = useState<RingingCall | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  // Guards the tap itself, not just the rendered disabled state: two taps in one frame
  // both read the same `busy` value, and only a ref is synchronous enough to stop that.
  const busyRef = useRef(false);

  const check = useCallback(async () => {
    // A hidden tab still needs to know, so that a missed ring is recorded rather than
    // discovered later; but it should not interrupt with sound, which the ringtone hook
    // handles by only starting while visible.
    try {
      const response = await fetch("/api/zenitsu/call/ring", { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as { call: RingingCall | null };
      setCall(body.call);
    } catch {
      // A transient failure must not clear a ring that is legitimately showing.
    }
  }, []);

  useEffect(() => {
    void check();

    // Polling is the floor, not the mechanism. It is what makes a ring appear when Realtime
    // is unavailable, unsubscribed, or the network is behind a proxy that drops websockets
    // — a real condition on this project, whose dashboard already pairs the two.
    const timer = window.setInterval(() => void check(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);

    // Realtime is the fast path: a publication dispatches on the next poll, but the *ring*
    // should not wait five seconds after that. The subscription only triggers the same
    // `check` the timer uses, so there is one reading of "is anything ringing at me" no
    // matter which path noticed.
    let removed: (() => void) | null = null;
    if (SUPABASE_CONFIGURED) {
      try {
        const client = getSupabaseBrowserClient();
        const subscription = client
          .channel("zenitsu-incoming-ring")
          .on("postgres_changes", { event: "*", schema: "public", table: "nextvo_call_sessions" }, () => void check())
          .subscribe();
        // Removing the channel is what stops the socket, not merely unsubscribing: an
        // unsubscribed channel still holds a connection open.
        removed = () => {
          void client.removeChannel(subscription);
        };
      } catch {
        // Not configured, or the client threw; the poll above carries the feature.
      }
    }

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      try {
        removed?.();
      } catch {
        // A failed teardown must not break unmounting.
      }
    };
  }, [check]);

  // Ask the server to drain the event queue while the dashboard is open. The cron route
  // does the same thing as a backstop, but the owner's own browser is the faster path and
  // it costs one request every 20 seconds.
  useEffect(() => {
    const fire = () => void fetch("/api/zenitsu/call/dispatch", { method: "POST" }).catch(() => undefined);
    const timer = window.setInterval(fire, 20_000);
    return () => window.clearInterval(timer);
  }, []);

  const visible = typeof document === "undefined" || document.visibilityState === "visible";
  useRingtone(Boolean(call) && visible && !answeredId);

  // Let the ring expire on its own if the owner does nothing, so "missed" is recorded
  // rather than the card sitting there indefinitely.
  useEffect(() => {
    if (!call?.ring_expires_at) return;
    const ms = new Date(call.ring_expires_at).getTime() - Date.now();
    if (ms <= 0) return;
    const timer = window.setTimeout(() => {
      void fetch("/api/zenitsu/call/ring", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callId: call.id, action: "missed" }),
      }).catch(() => undefined);
      setCall(null);
    }, ms);
    return () => window.clearTimeout(timer);
  }, [call]);

  async function act(action: "answer" | "decline") {
    if (!call) return;

    // Guard against a second tap before React has re-rendered `busy`. A double-answered
    // call is exactly the bug this component used to cause, so the guard lives in a ref
    // as well as in state: state updates are async, and two taps inside one frame both
    // read `busy === false`.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);

    try {
      if (action === "answer") {
        // The call page owns the Answer transition, and only the call page. This
        // component navigates; it does not POST. It used to do both, and the second
        // request failed with 409 because the session had already left `ringing` — so
        // the owner tapped Answer and the call broke.
        //
        // Handing off without a write means there is exactly one place that can move
        // `ringing → connecting`, which is what makes the transition testable.
        setAnsweredId(call.id);
        try {
          window.location.assign(`/zenitsu/call?accept=${call.id}`);
        } catch {
          // A blocked navigation must not strand the owner on a dead ring. Release the
          // guard so Answer can be pressed again, and say why nothing happened.
          setAnsweredId(null);
          setError("The call screen could not be opened. Try Answer again.");
        }
        return;
      }

      // Decline is this component's alone: the call page is never reached, so nothing
      // else can race it.
      const response = await fetch("/api/zenitsu/call/ring", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callId: call.id, action }),
      });
      const body = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(body.error ?? "That call is no longer ringing.");
        setCall(null);
        return;
      }

      setCall(null);
    } catch {
      setError("The server could not be reached. The call is still ringing.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  if (!call) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Incoming call from Zenitsu"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "radial-gradient(circle at 50% 30%, #16213a 0%, #070b14 70%)",
        display: "grid",
        placeItems: "center",
        padding: 20,
      }}
    >
      <div style={{ textAlign: "center", maxWidth: 420, width: "100%" }}>
        <div className="eyebrow" style={{ letterSpacing: 3 }}>
          INCOMING VOICE CALL
        </div>

        {/* Pulsing avatar: the ring is visible even when the browser refuses the tone. */}
        <div style={{ position: "relative", width: 132, height: 132, margin: "22px auto 12px" }}>
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: 0,
              borderRadius: "50%",
              border: "2px solid rgba(115,209,61,0.55)",
              animation: "nextvo-ring 1.8s ease-out infinite",
            }}
          />
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: 14,
              borderRadius: "50%",
              border: "2px solid rgba(115,209,61,0.35)",
              animation: "nextvo-ring 1.8s ease-out 0.5s infinite",
            }}
          />
          {/* The owner's own portrait of Zenitsu. A letter "Z" in a circle was a
              placeholder; this is the character people are actually being called by. */}
          <Image
            src="/zenitsu-avatar-256.png"
            alt=""
            aria-hidden
            width={80}
            height={80}
            style={{
              position: "absolute",
              inset: 26,
              borderRadius: "50%",
              objectFit: "cover",
              border: "2px solid rgba(115,209,61,0.5)",
            }}
            priority
          />
        </div>

        <h1 style={{ margin: "0 0 4px", fontSize: 30, letterSpacing: 1 }}>ZENITSU</h1>
        <p style={{ margin: "0 0 18px", opacity: 0.72 }}>{call.ring_reason ?? "Incoming call"}</p>

        {call.opening_message && (
          <p
            style={{
              margin: "0 0 24px",
              fontSize: 15,
              lineHeight: 1.55,
              background: "rgba(255,255,255,0.05)",
              border: "1px solid rgba(255,255,255,0.08)",
              borderRadius: 12,
              padding: "14px 16px",
            }}
          >
            “{call.opening_message}”
          </p>
        )}

        {error && <p style={{ color: "#f0b443", marginBottom: 12 }}>{error}</p>}

        <div style={{ display: "flex", gap: 40, justifyContent: "center", alignItems: "start" }}>
          <div>
            <button
              aria-label="Decline call"
              disabled={busy}
              onClick={() => void act("decline")}
              style={{
                width: 78,
                height: 78,
                borderRadius: "50%",
                border: "none",
                background: "#d64550",
                color: "white",
                display: "grid",
                placeItems: "center",
                cursor: busy ? "not-allowed" : "pointer",
              }}
            >
              <PhoneOff size={32} />
            </button>
            <div style={{ marginTop: 8, opacity: 0.75, fontSize: 13 }}>Decline</div>
          </div>
          <div>
            <button
              aria-label="Answer call"
              disabled={busy}
              onClick={() => void act("answer")}
              style={{
                width: 78,
                height: 78,
                borderRadius: "50%",
                border: "none",
                background: "#3fb950",
                color: "white",
                display: "grid",
                placeItems: "center",
                cursor: busy ? "not-allowed" : "pointer",
              }}
            >
              <Phone size={32} />
            </button>
            <div style={{ marginTop: 8, opacity: 0.75, fontSize: 13 }}>Answer</div>
          </div>
        </div>

        <p style={{ marginTop: 26, fontSize: 12, opacity: 0.55, lineHeight: 1.6 }}>
          <Volume2 size={12} style={{ verticalAlign: "-1px" }} /> {EVENT_CALL_DISCLOSURES[1]}
        </p>
      </div>
    </div>
  );
}
