import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import {
  cancelPreorderLocalFee,
  readPreorderLocalFee,
  requestPreorderLocalFee,
  type PreorderLocalFeeServiceResult,
} from "@/lib/server/preorder-local-fee";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "private, no-store, max-age=0" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bodySchema = z
  .object({
    action: z.enum(["request", "cancel"]),
    // This is intentionally a literal, not a truthy string/number coercion.
    confirmed: z.literal(true),
  })
  .strict();

type Params = { params: Promise<{ id: string }> };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

function serviceJson(result: PreorderLocalFeeServiceResult) {
  if (result.ok) return json({ ok: true, fee: result.fee });
  return json(
    {
      ok: false,
      code: result.code,
      error: result.error,
      ...(result.fee ? { fee: result.fee } : {}),
    },
    result.status,
  );
}

function validOrderId(id: string): boolean {
  return UUID.test(id);
}

export async function GET(_request: NextRequest, { params }: Params) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 403);

  const { id } = await params;
  if (!validOrderId(id)) return json({ ok: false, error: "That is not an order id." }, 400);
  return serviceJson(await readPreorderLocalFee(supabase, id));
}

export async function POST(request: NextRequest, { params }: Params) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ ok: false, error: "Supabase is not configured." }, 503);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user)) return json({ ok: false, error: "Administrator access required." }, 403);

  const { id } = await params;
  if (!validOrderId(id)) return json({ ok: false, error: "That is not an order id." }, 400);

  let input: z.infer<typeof bodySchema>;
  try {
    input = bodySchema.parse(await request.json());
  } catch {
    return json({ ok: false, error: "A valid action and explicit confirmation are required." }, 400);
  }

  const result =
    input.action === "request"
      ? await requestPreorderLocalFee(supabase, id)
      : await cancelPreorderLocalFee(supabase, id);
  return serviceJson(result);
}
