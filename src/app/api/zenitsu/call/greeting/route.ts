import type { NextRequest } from "next/server";
import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { isUuid } from "@/lib/server/zenitsu/history";
import { generateGreeting, greetingDecision, type GreetingTurn } from "@/lib/server/zenitsu/greeting";
import { loadZenitsuSettings } from "@/lib/zenitsu-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/zenitsu/call/greeting — the first line of an owner-started call.
 *
 * Generates the greeting through the real brain, stores it as the call's first
 * transcript line (origin "server", the same origin the ring flow uses), and returns
 * the text so the call screen can speak it before the microphone opens. The endpoint
 * is idempotent by transcript: an empty call generates, a call whose first line is the
 * stored greeting replays it without appending, and a call the owner already spoke in
 * is skipped. A retried request can therefore never produce two greetings.
 *
 * The greeting is a courtesy, not the call: any failure here (no provider, model
 * error, TTS-less deployment) answers with a stated reason and the call screen
 * proceeds to listening exactly as it did before greetings existed.
 */

const bodySchema = z.object({
  sessionId: z.string().uuid(),
});

export async function POST(request: NextRequest) {
  // Cheapest check first, deliberately before Supabase is constructed — same wording
  // as the chat route so one setup mistake has one explanation. A missing provider key
  // is a deployment fact the call screen should surface, not a stack trace.
  const anyProvider = ["NVIDIA_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"].some((name) =>
    Boolean(process.env[name]?.trim()),
  );
  if (!anyProvider) {
    return json(
      {
        error:
          "Zenitsu is not configured. Add NVIDIA_API_KEY (or GEMINI_API_KEY / OPENROUTER_API_KEY) to the Admin environment and redeploy.",
      },
      503,
    );
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return json({ error: "That call id is not valid." }, 400);
  if (!isUuid(parsed.data.sessionId)) return json({ error: "That call id is not valid." }, 400);
  const sessionId = parsed.data.sessionId;

  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  // The session must be live and belong to this admin. RLS scopes the read, exactly as
  // in the turn route, so another admin's id is a 404 rather than a greeting.
  const { data: session, error: sessionError } = await context.supabase
    .from("nextvo_call_sessions")
    .select("id,status,started_at,ended_at")
    .eq("id", sessionId)
    .maybeSingle();

  if (sessionError) return json({ error: "Could not read that call." }, 500);
  if (!session) return json({ error: "That call does not exist." }, 404);
  if ((session as { ended_at: string | null }).ended_at) return json({ error: "That call has ended." }, 409);

  const { data: turnRows, error: transcriptError } = await context.supabase.rpc("nextvo_call_transcript", {
    p_id: sessionId,
  });
  if (transcriptError) return json({ error: "Could not read that call's transcript." }, 500);

  const turns = ((turnRows ?? []) as Array<{ role: string; origin: string | null; content: string }>).map(
    (row): GreetingTurn => ({ role: row.role, origin: row.origin, content: row.content }),
  );

  const decision = greetingDecision(turns);
  if (decision.kind === "replay") {
    return json({ text: decision.text, generated: true, replayed: true });
  }
  if (decision.kind === "skip") {
    return json({ text: null, generated: false, reason: decision.reason });
  }

  // Same settings chat runs on: the configured address form, temperature and the
  // owner's panel model preference — the greeting must not be a second-class citizen.
  const settings = await loadZenitsuSettings(context.supabase as never);
  const greeting = await generateGreeting(new Date(), settings);
  if (!greeting.ok) return json({ error: greeting.reason }, 502);

  // Store before returning: the screen speaks what the transcript holds, and a failed
  // write means the caller treats this as "no greeting" rather than trusting text
  // that never became the call's record.
  const saved = await context.supabase.rpc("nextvo_call_add_turn", {
    p_session_id: sessionId,
    p_role: "zenitsu",
    p_content: greeting.text,
    p_origin: "server",
    p_at_seconds: 0,
  });
  if (saved.error) return json({ error: `The greeting could not be saved (${saved.error.message}).` }, 409);

  return json({ text: greeting.text, generated: true, replayed: false });
}
