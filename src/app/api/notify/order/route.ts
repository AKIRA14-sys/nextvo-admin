import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import {
  buildOrderMessage,
  readWhatsAppConfig,
  sendWhatsAppMessage,
  templateForStatus,
  type OrderForNotification,
} from "@/lib/server/whatsapp";
import { maskPhone } from "@/lib/phone";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Sends a WhatsApp status update for one order.
 *
 * Called from the orders page after a status change, but never trusted to be: the
 * session is checked here, and the order is re-read through the admin-guarded
 * `nextvo_admin_order_for_notification` RPC, so the client cannot dictate the recipient
 * or the message body (which is how an admin panel becomes an outbound SMS relay for
 * whoever has the URL).
 */

const bodySchema = z.object({
  orderId: z.string().uuid(),
  /** Which template; validated against the status mapping below. */
  template: z.enum(["order_confirmed", "order_shipped", "order_delivered", "payment_received"]),
});

const maxBodyBytes = 2048;
const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

export async function POST(request: NextRequest) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 401);

  let input: z.infer<typeof bodySchema>;
  try {
    input = bodySchema.parse(
      await readBoundedJson(request, {
        maxBytes: maxBodyBytes,
        contentType: "application/json",
        contentTypeMessage: "Send JSON.",
        invalidJsonMessage: "Send valid JSON.",
        tooLargeMessage: "Request body is too large.",
      }),
    );
  } catch (caught) {
    if (caught instanceof BodyLimitError) return json({ ok: false, error: caught.message }, caught.status);
    return json({ ok: false, error: "Expected { orderId, template }." }, 400);
  }

  // Rate limit on the existing admin-guarded RPC so one stuck button cannot page a
  // customer ten times. 20 messages a minute is far above real use.
  const { data: allowed, error: limitError } = await supabase.rpc("nextvo_consume_import_rate_limit", {
    p_window_seconds: 60,
    p_max_requests: 20,
  });
  if (limitError) {
    return json({ ok: false, error: "Could not check the sending limit; nothing was sent." }, 503);
  }
  if (allowed === false) return json({ ok: false, error: "Too many notifications. Wait a minute." }, 429);

  const { data: order, error: orderError } = await supabase.rpc("nextvo_admin_order_for_notification", {
    p_order_id: input.orderId,
  });
  if (orderError) return json({ ok: false, error: "Could not read that order." }, 500);
  if (!order) return json({ ok: false, error: "Order not found." }, 404);

  const record = order as OrderForNotification & { customer_phone: string | null; id: string };

  // The template must agree with the order's actual status. Otherwise a stale tab could
  // tell a customer their order shipped when it is still confirmed.
  const expected = templateForStatus(record.status);
  if (input.template !== "payment_received" && input.template !== expected) {
    return json({ ok: false, error: `This order is ${record.status}; that message does not apply.` }, 409);
  }

  const config = readWhatsAppConfig();
  const message = buildOrderMessage(input.template, record);
  const outcome = await sendWhatsAppMessage(config, record.customer_phone, message);

  // Log the attempt through the admin session. With no credentials this is a "skipped"
  // row, which is honest: nothing was sent, and the operator can see why.
  if (config) {
    const { error: logError } = await supabase.from("nextvo_notification_log").insert({
      channel: "whatsapp",
      order_id: record.id,
      template: input.template,
      recipient_masked: record.customer_phone ? maskPhone(record.customer_phone) : "none",
      status: outcome.status === "skipped" ? "skipped" : outcome.status,
      error_summary: outcome.status === "failed" ? outcome.reason : null,
    });
    if (logError) console.error(`[notify] Could not write the notification log: ${logError.message}`);
  }

  if (outcome.status === "failed") return json({ ok: false, error: outcome.reason }, 502);
  if (outcome.status === "skipped") return json({ ok: true, skipped: true, message: outcome.reason });
  return json({ ok: true, sent: true });
}
