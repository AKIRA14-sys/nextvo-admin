import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { readAiDraft } from "@/lib/server/nvidia";
import { generate } from "@/lib/server/ai/gateway";
import {
  assessSource,
  buildBriefBlock,
  buildPasteBlock,
  buildSourceBlock,
  describeFields,
  summariseDraft,
  systemPromptFor,
} from "@/lib/ai-product-draft";
import { templateForSubcategory, type SpecificationField } from "@/lib/product-specifications";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 32 * 1024;
const noStore = { "Cache-Control": "private, no-store, max-age=0" };

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...noStore, ...headers } });
}

/**
 * The category's fields are sent from the editor so the request stays stateless: the
 * route never guesses which template applies, it only validates against the one the
 * owner is currently looking at. That keeps the response aligned with the visible form.
 */
const fieldSchema = z.object({
  key: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  type: z.enum(["text", "number", "select", "custom_select", "multi_select", "boolean", "measurement"]),
  unit: z.string().max(20).optional(),
  units: z.array(z.string().max(20)).max(12).optional(),
  options: z.array(z.string().max(80)).max(60).optional(),
});

const bodySchema = z
  .object({
    /**
     * `supplier` reorganises an imported listing. `brief` writes from notes the owner
     * typed, which is the only option for print-on-demand and other in-house products.
     */
    mode: z.enum(["supplier", "brief", "paste"]).default("supplier"),
    notes: z.string().max(2000).nullish(),
    /** Text the owner pasted. In paste mode this replaces the imported listing entirely. */
    pasted_text: z.string().max(6000).nullish(),
    title: z.string().trim().min(1).max(300),
    brand: z.string().trim().max(150).nullish(),
    description: z.string().max(4000).nullish(),
    features: z.array(z.string().max(300)).max(40).optional(),
    specifications: z.record(z.string().max(120), z.string().max(500)).optional(),
    category_slug: z.string().trim().max(120).nullish(),
    subcategory_slug: z.string().trim().max(120).nullish(),
    fields: z.array(fieldSchema).max(60),
  })
  .refine((value) => value.mode !== "brief" || (value.notes ?? "").trim().length >= 3, {
    message: "Describe the product in a few words before asking for a draft.",
    path: ["notes"],
  })
  .refine((value) => value.mode !== "paste" || (value.pasted_text ?? "").trim().length >= 20, {
    message: "Paste at least a sentence of product description.",
    path: ["pasted_text"],
  })
  .refine(
    (value) =>
      value.mode !== "supplier" ||
      Boolean(
        (value.description ?? "").trim() ||
        (value.features ?? []).some((item) => item.trim()) ||
        Object.values(value.specifications ?? {}).some((item) => item?.trim()),
      ),
    { message: "This listing has no text to work from. Use the notes box instead.", path: ["description"] },
  );

export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  const headers = { "X-Request-ID": requestId };

  const supabase = await getSupabaseServerClient();
  if (!supabase) return json({ error: "Supabase is not configured.", request_id: requestId }, 503, headers);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAuthorizedAdmin(user))
    return json({ error: "Administrator access required.", request_id: requestId }, 403, headers);

  // Any configured provider is enough: the gateway falls back across all of them. The
  // message names the variables so an unconfigured deployment is self-explanatory.
  const anyProvider = ["NVIDIA_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"].some((name) =>
    Boolean(process.env[name]?.trim()),
  );
  if (!anyProvider)
    return json(
      {
        error:
          "AI drafting is not configured. Add NVIDIA_API_KEY (or GEMINI_API_KEY / OPENROUTER_API_KEY) to the Admin environment and redeploy.",
        request_id: requestId,
      },
      503,
      headers,
    );

  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes: maxBodyBytes,
      contentType: "application/json",
      contentTypeMessage: "Send the listing as JSON.",
      invalidJsonMessage: "Provide valid JSON describing the product.",
    });
  } catch (error) {
    const status = error instanceof BodyLimitError ? error.status : 400;
    return json(
      { error: error instanceof Error ? error.message : "Invalid request.", request_id: requestId },
      status,
      headers,
    );
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success)
    return json({ error: "The product details were not valid.", request_id: requestId }, 400, headers);
  const input = parsed.data;

  // Throttle with the existing admin counter rather than adding a table: drafting is
  // a paid third-party call, and an unbounded button is a way to burn a quota.
  const { data: allowed, error: rateLimitError } = await supabase.rpc("nextvo_consume_import_rate_limit", {
    p_window_seconds: 60,
    p_max_requests: 10,
  });
  if (rateLimitError)
    return json(
      {
        error: "AI drafting throttling is unavailable, so the request was refused.",
        request_id: requestId,
      },
      503,
      headers,
    );
  if (!allowed)
    return json(
      { error: "Too many AI drafts in the last minute. Wait and try again.", request_id: requestId },
      429,
      headers,
    );

  // The template the editor is showing wins: the model may only return those keys.
  const template: SpecificationField[] =
    input.fields.length > 0
      ? (input.fields as SpecificationField[])
      : templateForSubcategory(input.category_slug, input.subcategory_slug).filter((field) => field.key !== "brand");

  const mode = input.mode;
  const source =
    mode === "brief"
      ? buildBriefBlock(input.notes ?? "", input.title, input.brand)
      : mode === "paste"
        ? buildPasteBlock(input.pasted_text ?? "", input.title, input.brand)
        : buildSourceBlock({
            title: input.title,
            brand: input.brand,
            description: input.description,
            features: input.features,
            specifications: input.specifications,
          });

  // Reported rather than enforced: the owner may know the listing is thin and still
  // want the little it can give. The editor warns before the click; this repeats it.
  const assessment = mode === "supplier" ? assessSource(input as never) : { thin: false, reason: "", advice: "" };

  const result = await generate({
    // Reorganising supplier text into typed fields. NVIDIA is the preferred model for
    // this because it follows the "do not invent" instruction most reliably.
    task: "product_draft",
    agent: "system",
    json: true,
    messages: [
      { role: "system", content: systemPromptFor(mode) },
      {
        role: "user",
        // The paste mode sends the owner's text; supplier mode sends the imported listing.
        content:
          mode === "brief"
            ? `Available specification fields:\n${describeFields(template)}\n\n${source}`
            : `Available specification fields:\n${describeFields(template)}\n\nSupplier listing:\n${source}`,
      },
    ],
  });

  if (!result.ok) {
    console.warn(`[ai-draft ${requestId}] gateway failure=${result.failure} attempts=${result.attempts.length}`);
    const status = result.failure === "budget_exhausted" ? 429 : 502;
    return json({ error: result.message, request_id: requestId }, status, headers);
  }

  const read = readAiDraft(
    result.text,
    template.map((field) => field.key),
  );
  if (!read.ok) {
    // Log enough to diagnose a repeat without the reply itself, which can echo the
    // pasted supplier text back into the platform logs.
    console.warn(
      `[ai-draft ${requestId}] unusable reply: failure=${read.failure} reason=${read.reason} ` +
        `chars=${result.text.length} provider=${result.provider} model=${result.model} ` +
        `attempts=${result.attempts.length}`,
    );
    // The reason is surfaced rather than replaced with a generic message: "cut off, try
    // a shorter description" is actionable, "could not be used" is not.
    return json({ error: `${read.reason} Nothing was changed.`, request_id: requestId }, 502, headers);
  }

  const summary = summariseDraft(read.draft, template, input.description ?? "");
  return json(
    {
      draft: {
        description: read.draft.description.trim(),
        whats_in_the_box: summary.boxItems,
        how_to_use: summary.howToUse,
        specifications: summary.found,
      },
      missing: summary.missing,
      dropped: read.dropped,
      /** Only paste mode fills this. Shown to the owner so an assumption can be corrected. */
      assumed: read.draft.assumed,
      mode,
      // Lets the editor say "thin listing" alongside the result, not only before it.
      thin_source: assessment.thin,
      request_id: requestId,
    },
    200,
    headers,
  );
}
