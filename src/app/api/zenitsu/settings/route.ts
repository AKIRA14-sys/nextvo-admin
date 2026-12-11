import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import { loadZenitsuSettings, type ZenitsuSettings } from "@/lib/zenitsu-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/zenitsu/settings — the parsed Zenitsu settings, server-side.
 *
 * The settings page writes through the browser's Supabase client (unchanged); this
 * endpoint exists for the call surfaces, which need one setting — whether written
 * responses are shown during calls — without re-implementing the parser in the client.
 *
 * Only non-secret preferences are returned. There is no API key, no token and no
 * provider configuration in a `ZenitsuSettings` row, so nothing here can leak.
 */
export async function GET() {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  // `as never` is the established bridge here: loadZenitsuSettings takes the minimal
  // query shape it needs, and the route's Supabase client satisfies it at runtime.
  const settings: ZenitsuSettings = await loadZenitsuSettings(context.supabase as never);
  return json({
    settings: {
      addressAs: settings.addressAs,
      askClosingQuestion: settings.askClosingQuestion,
      showWrittenResponsesDuringCalls: settings.showWrittenResponsesDuringCalls,
      voiceId: settings.voiceId,
      // Deliberately excluded: instructions (owner prose, useful to keep out of a
      // casual fetch), temperature and reply budget (settings-page concerns).
    },
  });
}
