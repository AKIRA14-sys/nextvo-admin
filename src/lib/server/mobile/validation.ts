import { z } from "zod";
import { BodyLimitError, readBoundedJson } from "@/lib/server/bounded-body";
import { json } from "./auth";

/**
 * Input helpers shared by the mobile routes.
 *
 * Every route that accepts a body uses the same bounded reader and the same error shape,
 * so the app has one parser for failures and an oversized body cannot be buffered before
 * a check runs.
 */

export const MOBILE_JSON_BODY = 16 * 1024;

export type ParsedBody<T> = { ok: true; data: T } | { ok: false; response: Response };

/** Reads and validates a JSON body from a mobile request. */
export async function parseMobileBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  maxBytes = MOBILE_JSON_BODY,
): Promise<ParsedBody<T>> {
  let raw: unknown;
  try {
    raw = await readBoundedJson(request, {
      maxBytes,
      contentType: "application/json",
      contentTypeMessage: "Send JSON.",
      invalidJsonMessage: "Provide valid JSON.",
    });
  } catch (error) {
    const status = error instanceof BodyLimitError ? error.status : 400;
    return {
      ok: false,
      response: json({ error: error instanceof Error ? error.message : "Invalid request." }, status),
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: json({ error: parsed.error.issues[0]?.message ?? "That request was not valid." }, 400),
    };
  }
  return { ok: true, data: parsed.data };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCallId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** A paged query read from the URL: q, limit, offset with the same bounds as the web history. */
export const mobileListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

export function readListQuery(url: string): z.infer<typeof mobileListQuery> {
  const params = new URL(url).searchParams;
  return mobileListQuery.parse({
    q: params.get("q") ?? undefined,
    limit: params.get("limit") ?? undefined,
    offset: params.get("offset") ?? undefined,
  });
}
