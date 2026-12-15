import { json, requireMobileAdmin } from "@/lib/server/mobile/auth";
import { nextBriefing, type BriefingRule } from "@/lib/server/mobile/schedule";
import { listConversations } from "@/lib/server/zenitsu/history";

/**
 * GET /api/mobile/home — everything the Home screen shows, in one round trip.
 *
 * The Home screen is a glance: who you are, whether Zenitsu is reachable, the last
 * conversation, the next briefing and recent notifications. All of it is read through
 * the caller's own token, so `auth.uid()` and RLS decide what comes back — there is no
 * mobile-only cache and no figure is stored here. The app displays these values as-of
 * `serverTime`, and never offlines a number as if it were current.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type NotificationRow = {
  id: number;
  template: string;
  schedule_kind: string | null;
  status: string;
  detail: string | null;
  created_at: string;
  channel: string;
};

export async function GET(request: Request) {
  const context = await requireMobileAdmin(request);
  if ("response" in context) return context.response;

  const now = new Date();

  // The last conversation, if any. A read failure is reported as "unavailable" rather
  // than failing the whole Home screen: the call button and settings must still work.
  let lastConversation: { id: string; title: string; lastMessageAt: string | null; snippet: string | null } | null =
    null;
  let conversationsAvailable = true;
  try {
    const conversations = await listConversations(context.supabase, { limit: 1 });
    const top = conversations[0];
    if (top) {
      lastConversation = {
        id: top.id,
        title: top.title,
        lastMessageAt: top.last_message_at ?? top.updated_at ?? null,
        snippet: top.snippet ?? null,
      };
    }
  } catch {
    conversationsAvailable = false;
  }

  // Briefing rules determine whether the "next briefing" shown is a real scheduled one.
  let briefingRules: BriefingRule[] = [
    { kind: "morning_briefing", enabled: true },
    { kind: "evening_briefing", enabled: true },
  ];
  try {
    const { data } = await context.supabase
      .from("nextvo_notification_rules")
      .select("kind, enabled")
      .in("kind", ["morning_briefing", "evening_briefing"]);
    if (Array.isArray(data) && data.length > 0) {
      briefingRules = (data as Array<{ kind: string; enabled: boolean }>).map((rule) => ({
        kind: rule.kind,
        enabled: rule.enabled !== false,
      }));
    }
  } catch {
    // Defaults (both enabled) already reflect the seeded rules.
  }

  let notifications: Array<{
    id: number;
    kind: string;
    title: string;
    status: string;
    detail: string | null;
    createdAt: string;
  }> = [];
  try {
    const { data, error } = await context.supabase
      .from("nextvo_notification_log")
      .select("id, template, schedule_kind, status, detail, created_at, channel")
      .order("created_at", { ascending: false })
      .limit(5);
    if (!error && Array.isArray(data)) {
      notifications = (data as NotificationRow[]).map((row) => ({
        id: row.id,
        kind: row.schedule_kind ?? row.template,
        title: notificationTitle(row.schedule_kind ?? row.template),
        status: row.status,
        detail: row.detail,
        createdAt: row.created_at,
      }));
    }
  } catch {
    // Notifications are a convenience on Home; an unavailable log shows as empty.
  }

  return json({
    account: { id: context.user.id, email: context.user.email ?? null },
    serverTime: now.toISOString(),
    connection: {
      authenticated: true,
      conversationsAvailable,
    },
    lastConversation,
    nextBriefing: nextBriefing(now, briefingRules),
    notifications,
  });
}

/** Human titles for the notification kinds that can appear on Home. */
function notificationTitle(kind: string): string {
  switch (kind) {
    case "morning_briefing":
      return "Morning briefing";
    case "evening_briefing":
      return "Evening briefing";
    case "low_stock_digest":
      return "Low-stock digest";
    case "order_attention":
      return "Orders needing attention";
    case "product_published":
      return "Product published call";
    default:
      return kind.replace(/_/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
  }
}
