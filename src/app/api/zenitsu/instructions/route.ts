import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  listInstructionVersions,
  liveInstructionsFromRow,
  publishInstruction,
  rollbackInstruction,
  saveInstructionDraft,
} from "@/lib/server/zenitsu/instructions";
import { ZENITSU_SETTINGS_KEY } from "@/lib/zenitsu-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET  /api/zenitsu/instructions — version history + the live instructions.
 * POST /api/zenitsu/instructions — draft | publish | rollback.
 *
 * Admin-gated. `publish` is the only server path that writes the live instructions
 * field (the settings page's own save also updates history when the text changes),
 * and it refuses empty/oversized content before touching anything. Drafts never
 * affect production. Auditing happens inside the instruction functions.
 */

const bodySchema = z.object({
  action: z.enum(["draft", "publish", "rollback"]),
  content: z.string().max(4000).optional(),
  versionId: z.string().uuid().optional(),
});

export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  try {
    const versions = await listInstructionVersions(context.supabase as never);
    // The live value is read with the service client (server-side only) so the
    // editor can show exactly what production uses without the settings GET's
    // deliberate exclusion of owner prose.
    let live = "";
    const admin = getSupabaseAdminClient();
    if (admin) {
      const { data } = await admin
        .from("nextvo_store_settings")
        .select("value")
        .eq("key", ZENITSU_SETTINGS_KEY)
        .maybeSingle();
      live = liveInstructionsFromRow(data ? (data as { value: unknown }).value : null);
    }
    return json({ versions, live });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not read instruction versions." }, 500);
  }
}

export async function POST(request: Request) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: "Provide valid JSON." }, 400);
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return json({ error: parsed.error.issues[0]?.message ?? "That request was not valid." }, 400);

  const userId = context.user.id;
  try {
    if (parsed.data.action === "draft") {
      const version = await saveInstructionDraft(context.supabase as never, userId, parsed.data.content);
      return json({ version }, 201);
    }
    if (parsed.data.action === "publish") {
      const result = await publishInstruction(context.supabase as never, userId, parsed.data.content);
      return json({ version: result.version, live: result.content });
    }
    if (parsed.data.action === "rollback") {
      if (!parsed.data.versionId) return json({ error: "versionId is required." }, 400);
      const result = await rollbackInstruction(context.supabase as never, userId, parsed.data.versionId);
      return json({ version: result.version, live: result.content });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "That instruction change failed." }, 400);
  }
}
