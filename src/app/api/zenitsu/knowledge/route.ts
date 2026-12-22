import { z } from "zod";
import { isDenied, json, requireAdmin } from "@/lib/server/zenitsu/guard";
import {
  auditKnowledge,
  canTransition,
  createKnowledge,
  KNOWLEDGE_CATEGORIES,
  KNOWLEDGE_STATUSES,
  listKnowledge,
  listKnowledgeRevisions,
  listTeachExamples,
  previewKnowledgeBlock,
  transitionKnowledge,
  updateKnowledge,
  validateKnowledgeInput,
  type KnowledgeCategory,
  type KnowledgeStatus,
} from "@/lib/server/zenitsu/knowledge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET  /api/zenitsu/knowledge?kind=knowledge|teach&status=&category=&q=
 * POST /api/zenitsu/knowledge — create / update / transition for entries AND examples.
 *
 * Admin-gated by the same `requireAdmin` guard the rest of the assistant surface uses.
 * Every mutation writes an audit row (who, what, outcome). The conversation code never
 * imports this module's write paths — customer messages reach only the read-only
 * retrieval in `knowledge.ts`.
 */

const bodySchema = z.object({
  action: z.enum([
    "create",
    "update",
    "transition",
    "example_create",
    "example_update",
    "example_transition",
    // Read-only actions: no row is written, no status moves.
    "revisions",
    "preview",
  ]),
  id: z.string().uuid().optional(),
  /** The sample query for `preview` — what the owner would ask. */
  message: z.string().max(1000).optional(),
  category: z.string().max(40).optional(),
  title: z.string().max(200).optional(),
  content: z.string().max(4000).optional(),
  question: z.string().max(1000).optional(),
  preferred_answer: z.string().max(4000).optional(),
  explanation: z.string().max(2000).optional(),
  status: z.string().max(30).optional(),
});

function isCategory(value: unknown): value is KnowledgeCategory {
  return typeof value === "string" && (KNOWLEDGE_CATEGORIES as readonly string[]).includes(value);
}
function isStatus(value: unknown): value is KnowledgeStatus {
  return typeof value === "string" && (KNOWLEDGE_STATUSES as readonly string[]).includes(value);
}

export async function GET(request: Request) {
  const context = await requireAdmin();
  if (isDenied(context)) return context.response;

  const url = new URL(request.url);
  const kind = url.searchParams.get("kind") === "teach" ? "teach" : "knowledge";
  const statusParam = url.searchParams.get("status");
  const categoryParam = url.searchParams.get("category");
  const q = url.searchParams.get("q");

  const filters = {
    status: isStatus(statusParam) ? statusParam : undefined,
    category: isCategory(categoryParam) ? categoryParam : undefined,
    q: q ?? undefined,
  };

  try {
    const items =
      kind === "teach"
        ? await listTeachExamples(context.supabase as never, filters)
        : await listKnowledge(context.supabase as never, filters);
    return json({ kind, items });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Could not read that list." }, 500);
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

  const data = parsed.data;
  const userId = context.user.id;

  try {
    if (data.action === "create") {
      const check = validateKnowledgeInput({ category: data.category, title: data.title, content: data.content });
      if (!check.ok) return json({ error: check.reason }, 400);
      const row = await createKnowledge(context.supabase as never, userId, {
        category: data.category as KnowledgeCategory,
        title: data.title!,
        content: data.content!,
        status: data.status === "approved" ? "approved" : "draft",
      });
      await auditKnowledge(
        context.supabase as never,
        userId,
        "knowledge_create",
        "nextvo_zenitsu_knowledge",
        "succeeded",
        {
          title: row.title,
          status: row.status,
        },
        row.id,
      );
      return json({ item: row }, 201);
    }

    if (data.action === "update") {
      if (!data.id) return json({ error: "id is required." }, 400);
      const check = validateKnowledgeInput({ category: data.category, title: data.title, content: data.content });
      if (!check.ok) return json({ error: check.reason }, 400);
      const row = await updateKnowledge(context.supabase as never, userId, data.id, {
        category: isCategory(data.category) ? data.category : undefined,
        title: data.title,
        content: data.content,
      });
      await auditKnowledge(
        context.supabase as never,
        userId,
        "knowledge_update",
        "nextvo_zenitsu_knowledge",
        "succeeded",
        {
          title: row.title,
          status: row.status,
        },
        row.id,
      );
      return json({ item: row });
    }

    if (data.action === "transition") {
      if (!data.id || !isStatus(data.status)) return json({ error: "id and a valid status are required." }, 400);
      const row = await transitionKnowledge(context.supabase as never, userId, data.id, data.status);
      await auditKnowledge(
        context.supabase as never,
        userId,
        "knowledge_transition",
        "nextvo_zenitsu_knowledge",
        "succeeded",
        { to: data.status, title: row.title },
        row.id,
      );
      return json({ item: row });
    }

    // Read-only: the revision history of one entry (who/when/what changed).
    if (data.action === "revisions") {
      if (!data.id) return json({ error: "id is required." }, 400);
      const revisions = await listKnowledgeRevisions(context.supabase as never, data.id);
      return json({ revisions, me: userId, meEmail: context.user.email ?? null });
    }

    // Read-only: the exact approved-knowledge block this query would load — the same
    // loaders and renderer the conversation uses, with no model call and no guessing.
    if (data.action === "preview") {
      const message = data.message?.trim() ?? "";
      if (!message) return json({ error: "message is required." }, 400);
      const preview = await previewKnowledgeBlock(context.supabase as never, message);
      return json(preview);
    }

    // Teach examples — same status machine, same audit trail.
    if (data.action === "example_create" || data.action === "example_update") {
      if (data.action === "example_update" && !data.id) return json({ error: "id is required." }, 400);
      if (!isCategory(data.category)) return json({ error: "A valid category is required." }, 400);
      const question = data.question?.trim() ?? "";
      const preferred = data.preferred_answer?.trim() ?? "";
      const explanation = data.explanation?.trim() ?? "";
      if (!question || question.length > 1000) return json({ error: "question must be 1-1000 characters." }, 400);
      if (!preferred || preferred.length > 4000)
        return json({ error: "preferred_answer must be 1-4000 characters." }, 400);
      if (!explanation || explanation.length > 2000)
        return json({ error: "explanation must be 1-2000 characters." }, 400);

      const supabase = context.supabase;
      const status: KnowledgeStatus = data.status === "approved" ? "approved" : "draft";
      const row =
        data.action === "example_create"
          ? (
              await supabase
                .from("nextvo_zenitsu_teach_examples")
                .insert({
                  question,
                  preferred_answer: preferred,
                  explanation,
                  category: data.category,
                  status,
                  created_by: userId,
                  updated_by: userId,
                })
                .select("id,question,preferred_answer,explanation,category,status,created_at,updated_at")
                .single()
            ).data
          : (
              await supabase
                .from("nextvo_zenitsu_teach_examples")
                .update({
                  question,
                  preferred_answer: preferred,
                  explanation,
                  category: data.category,
                  updated_by: userId,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", data.id)
                .select("id,question,preferred_answer,explanation,category,status,created_at,updated_at")
                .single()
            ).data;
      if (!row) return json({ error: "The example could not be saved." }, 500);
      await auditKnowledge(
        context.supabase as never,
        userId,
        data.action === "example_create" ? "teach_create" : "teach_update",
        "nextvo_zenitsu_teach_examples",
        "succeeded",
        { question: question.slice(0, 200), status },
        (row as { id: string }).id,
      );
      return json({ item: row }, data.action === "example_create" ? 201 : 200);
    }

    if (data.action === "example_transition") {
      if (!data.id || !isStatus(data.status)) return json({ error: "id and a valid status are required." }, 400);
      const supabase = context.supabase;
      const { data: current, error: readError } = await supabase
        .from("nextvo_zenitsu_teach_examples")
        .select("id,status,question")
        .eq("id", data.id)
        .maybeSingle();
      if (readError) return json({ error: readError.message }, 500);
      if (!current) return json({ error: "That example does not exist." }, 404);
      const from = (current as { status: KnowledgeStatus }).status;
      if (!canTransition(from, data.status)) {
        return json(
          {
            error: `Cannot move a ${from} example to ${data.status}. The workflow is draft → pending_approval → approved, with archived reachable from draft/approved and archived returning to draft.`,
          },
          400,
        );
      }
      const { data: row, error } = await supabase
        .from("nextvo_zenitsu_teach_examples")
        .update({ status: data.status, updated_by: userId, updated_at: new Date().toISOString() })
        .eq("id", data.id)
        .select("id,question,preferred_answer,explanation,category,status,created_at,updated_at")
        .single();
      if (error) return json({ error: error.message }, 500);
      await auditKnowledge(
        context.supabase as never,
        userId,
        "teach_transition",
        "nextvo_zenitsu_teach_examples",
        "succeeded",
        { to: data.status },
        data.id,
      );
      return json({ item: row });
    }

    return json({ error: "Unknown action." }, 400);
  } catch (error) {
    const message = error instanceof Error ? error.message : "That change failed.";
    await auditKnowledge(
      context.supabase as never,
      userId,
      `knowledge_${data.action}`,
      "nextvo_zenitsu_knowledge",
      "failed",
      {
        reason: message.slice(0, 300),
      },
    ).catch(() => null);
    return json({ error: message }, 400);
  }
}
