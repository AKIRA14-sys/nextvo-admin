"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Image from "next/image";
import { Bot, Info, RotateCcw, Save, ShieldAlert, Volume2 } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { SUPABASE_CONFIGURED } from "@/lib/supabase/config";
import { safeError } from "@/lib/format";
import {
  DEFAULT_ZENITSU_SETTINGS,
  ZENITSU_SETTINGS_KEY,
  ZENITSU_SETTINGS_LIMITS,
  parseZenitsuSettings,
  type ZenitsuSettings,
} from "@/lib/zenitsu-settings";

/**
 * Zenitsu's settings.
 *
 * Every field here changes what the assistant actually does, or it is not here. A settings
 * page full of switches that nothing reads is worse than no page at all, so each control
 * below is wired to a real consumer:
 *
 *   instructions      -> appended to the system prompt on every chat turn
 *   temperature       -> the model call's sampling temperature
 *   maxReplyTokens    -> the model call's output cap
 *   addressAs         -> a required line in the prompt ("sir")
 *   voiceId           -> the Fish voice used for spoken replies
 *   askClosingQuestion-> whether a reply may end with a question
 *   showWrittenResponsesDuringCalls -> whether the written answer is visible on screen
 *                                     while a call is speaking it (default: on)
 *
 * The two safety rules — never invent a number, never claim an action was completed — are
 * shown but not editable. They are the reason this assistant can be trusted, and a form
 * that could switch them off would be a form that could make Zenitsu lie.
 */

const { maxInstructionsChars, minTemperature, maxTemperature, minTokens, maxTokens } = ZENITSU_SETTINGS_LIMITS;

export default function ZenitsuSettingsPage() {
  const [form, setForm] = useState<ZenitsuSettings>(DEFAULT_ZENITSU_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) {
      setError("Supabase is not configured, so settings cannot be read or saved.");
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const { data, error: readError } = await getSupabaseBrowserClient()
        .from("nextvo_store_settings")
        .select("key, value")
        .eq("key", ZENITSU_SETTINGS_KEY)
        .maybeSingle();
      if (readError) setError(`Settings could not be read: ${safeError(readError)}`);
      else setForm(parseZenitsuSettings((data as { value?: unknown } | null)?.value));
    } catch (caught) {
      setError(`Settings could not be read: ${safeError(caught)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSuccess(null);

    // Validated before the write, and again by parseZenitsuSettings on the way back in:
    // the database is not a type system, and a hand-edited row must not become a prompt.
    if (form.temperature < minTemperature || form.temperature > maxTemperature) {
      setError(`Temperature must be between ${minTemperature} and ${maxTemperature}.`);
      return;
    }
    if (form.maxReplyTokens < minTokens || form.maxReplyTokens > maxTokens) {
      setError(`Reply limit must be between ${minTokens} and ${maxTokens} tokens.`);
      return;
    }
    if (form.instructions.length > maxInstructionsChars) {
      setError(`Instructions must be ${maxInstructionsChars} characters or fewer.`);
      return;
    }
    if (!form.addressAs.trim()) {
      setError("Choose how Zenitsu should address you. An empty value would leave it guessing.");
      return;
    }

    setBusy(true);
    try {
      const { error: saveError } = await getSupabaseBrowserClient()
        .from("nextvo_store_settings")
        .upsert({
          key: ZENITSU_SETTINGS_KEY,
          value: {
            instructions: form.instructions.trim(),
            temperature: form.temperature,
            maxReplyTokens: Math.round(form.maxReplyTokens),
            voiceId: form.voiceId.trim(),
            addressAs: form.addressAs.trim(),
            askClosingQuestion: form.askClosingQuestion,
            showWrittenResponsesDuringCalls: form.showWrittenResponsesDuringCalls,
          },
          updated_at: new Date().toISOString(),
        });
      if (saveError) setError(`Settings were not saved: ${safeError(saveError)}`);
      else setSuccess("Saved. The next message Zenitsu answers will use these settings.");
    } catch (caught) {
      setError(`Settings could not be saved: ${safeError(caught)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">ZENITSU</div>
          <h1>Assistant settings</h1>
          <p style={{ margin: "6px 0 0", opacity: 0.75 }}>
            How Zenitsu speaks, what it knows about your business, and how much it may say.
          </p>
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <button type="button" className="button" onClick={() => void load()} disabled={busy || loading}>
            <RotateCcw size={15} /> Reload
          </button>
          <button type="submit" form="zenitsu-settings" className="button primary" disabled={busy || loading}>
            <Save size={15} /> {busy ? "Saving…" : "Save settings"}
          </button>
        </div>
      </div>

      {loading && <div className="card">Reading settings…</div>}

      {error && (
        <div className="notice" style={{ marginBottom: 16 }}>
          <ShieldAlert size={16} /> <div>{error}</div>
        </div>
      )}
      {success && (
        <div className="notice" style={{ marginBottom: 16 }}>
          <Info size={16} /> <div>{success}</div>
        </div>
      )}

      <form id="zenitsu-settings" onSubmit={save} style={{ display: "grid", gap: 16 }}>
        <div className="card" style={{ display: "flex", gap: 18, alignItems: "center" }}>
          <Image
            src="/zenitsu-avatar-256.png"
            alt="Zenitsu"
            width={72}
            height={72}
            style={{ borderRadius: "50%", border: "2px solid rgba(115,209,61,0.45)", flexShrink: 0 }}
            priority
          />
          <div>
            <div className="eyebrow" style={{ marginBottom: 4 }}>
              PROFILE
            </div>
            <h2 style={{ margin: 0, fontSize: 20 }}>Zenitsu</h2>
            <p style={{ margin: "4px 0 0", opacity: 0.72, fontSize: 13.5 }}>
              This is the face shown when Zenitsu calls you. Change the image by replacing{" "}
              <code>public/zenitsu-avatar.png</code>.
            </p>
          </div>
        </div>

        <div className="card">
          <div className="eyebrow">HOW IT ADDRESSES YOU</div>
          <label htmlFor="addressAs" style={{ display: "block", margin: "10px 0 6px", fontSize: 13.5 }}>
            Address me as
          </label>
          <input
            id="addressAs"
            value={form.addressAs}
            maxLength={ZENITSU_SETTINGS_LIMITS.maxAddressChars}
            onChange={(event) => setForm({ ...form, addressAs: event.target.value })}
            placeholder="sir"
            style={{ maxWidth: 240 }}
          />
          <p style={{ margin: "8px 0 0", opacity: 0.72, fontSize: 13 }}>
            Used once at the start of each reply, the way Jarvis says “sir”. Set it to anything — “boss”, your name, or
            leave it blank to drop the habit entirely.
          </p>
        </div>

        <div className="card">
          <div className="eyebrow">WHAT IT KNOWS ABOUT YOUR BUSINESS</div>
          <label htmlFor="instructions" style={{ display: "block", margin: "10px 0 6px", fontSize: 13.5 }}>
            Standing instructions
          </label>
          <textarea
            id="instructions"
            rows={8}
            value={form.instructions}
            maxLength={maxInstructionsChars}
            onChange={(event) => setForm({ ...form, instructions: event.target.value })}
            placeholder={
              "Trading hours, who your suppliers are, how you want briefings ordered,\nanything Zenitsu should always assume."
            }
            style={{ width: "100%", fontFamily: "inherit", lineHeight: 1.6 }}
          />
          <p style={{ margin: "8px 0 0", opacity: 0.72, fontSize: 13 }}>
            {form.instructions.length} / {maxInstructionsChars} characters. These are added to Zenitsu&apos;s fixed
            instructions, never in place of them — they provide context, not new powers.
          </p>
        </div>

        <div className="card">
          <div className="eyebrow">HOW IT ANSWERS</div>
          <div style={{ display: "grid", gap: 18, marginTop: 12 }}>
            <div>
              <label htmlFor="temperature" style={{ display: "block", marginBottom: 6, fontSize: 13.5 }}>
                Temperature — {form.temperature.toFixed(2)}
              </label>
              <input
                id="temperature"
                type="range"
                min={minTemperature}
                max={maxTemperature}
                step={0.05}
                value={form.temperature}
                onChange={(event) => setForm({ ...form, temperature: Number(event.target.value) })}
                style={{ width: "100%", maxWidth: 420 }}
              />
              <p style={{ margin: "6px 0 0", opacity: 0.72, fontSize: 13 }}>
                0 is precise and repeatable, which is what you want for figures. Above 0.5 it starts paraphrasing, and a
                paraphrased number is a wrong number.
              </p>
            </div>

            <div>
              <label htmlFor="maxReplyTokens" style={{ display: "block", marginBottom: 6, fontSize: 13.5 }}>
                Longest reply — {form.maxReplyTokens} tokens
              </label>
              <input
                id="maxReplyTokens"
                type="range"
                min={minTokens}
                max={maxTokens}
                step={50}
                value={form.maxReplyTokens}
                onChange={(event) => setForm({ ...form, maxReplyTokens: Number(event.target.value) })}
                style={{ width: "100%", maxWidth: 420 }}
              />
              <p style={{ margin: "6px 0 0", opacity: 0.72, fontSize: 13 }}>
                Roughly {Math.round(form.maxReplyTokens * 0.75)} words. It also caps what one answer can cost.
              </p>
            </div>

            <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 13.5 }}>
              <input
                type="checkbox"
                checked={form.askClosingQuestion}
                onChange={(event) => setForm({ ...form, askClosingQuestion: event.target.checked })}
                style={{ marginTop: 3 }}
              />
              <span>
                May end a reply with a question
                <br />
                <span style={{ opacity: 0.72 }}>
                  Useful for a conversation, noise on a briefing. Off makes every answer a statement.
                </span>
              </span>
            </label>
          </div>
        </div>

        <div className="card">
          <div className="eyebrow">
            <Volume2 size={12} style={{ verticalAlign: "-1px" }} /> VOICE
          </div>
          <label htmlFor="voiceId" style={{ display: "block", margin: "10px 0 6px", fontSize: 13.5 }}>
            Fish Audio voice id
          </label>
          <input
            id="voiceId"
            value={form.voiceId}
            onChange={(event) => setForm({ ...form, voiceId: event.target.value })}
            placeholder="Leave blank to use FISH_VOICE_ID_ZENITSU from the environment"
            style={{ width: "100%", maxWidth: 520 }}
          />
          <p style={{ margin: "8px 0 0", opacity: 0.72, fontSize: 13 }}>
            The voice that reads replies aloud on a call. The API key stays in the environment, never here — a key in a
            form field ends up in a screenshot.
          </p>

          <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 13.5, marginTop: 16 }}>
            <input
              type="checkbox"
              checked={form.showWrittenResponsesDuringCalls}
              onChange={(event) => setForm({ ...form, showWrittenResponsesDuringCalls: event.target.checked })}
              style={{ marginTop: 3 }}
            />
            <span>
              Show written responses during calls
              <br />
              <span style={{ opacity: 0.72 }}>
                On by default: the transcript of what Zenitsu is saying stays on screen while it speaks. Switching it
                off hides only those written replies — controls, statuses and errors are always visible.
              </span>
            </span>
          </label>
        </div>

        <div className="notice">
          <ShieldAlert size={16} />
          <div>
            <strong>Not editable, by design.</strong> Zenitsu never invents a figure and never claims an action was
            completed without a tool confirming it. Spending money, purchases, refunds and settings changes still need
            your approval. These are not preferences — they are what makes its answers worth trusting.
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, paddingBottom: 24 }}>
          <button type="submit" className="button primary" disabled={busy || loading}>
            <Save size={15} /> {busy ? "Saving…" : "Save settings"}
          </button>
          <button
            type="button"
            className="button"
            disabled={busy || loading}
            onClick={() => {
              setForm(DEFAULT_ZENITSU_SETTINGS);
              setSuccess(null);
              setError(null);
            }}
          >
            <Bot size={15} /> Reset to defaults
          </button>
        </div>
      </form>
    </>
  );
}
