/**
 * Part 6 — knowledge, teach examples, instruction versioning.
 *
 * Verifies: the approval state machine; approved-only retrieval (SQL filter AND
 * defensive rendering); prompt-block construction and truncation; empty/oversized
 * instruction protection with no write on failure; rollback through the same guarded
 * publish path; admin gating and auditing on the routes; the settings save recording
 * a version when the live text changes; customer messages having no write path to any
 * of it; and the migration file's tables, checks and RLS.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  canTransition,
  KNOWLEDGE_CATEGORIES,
  KNOWLEDGE_STATUSES,
  knowledgePromptBlock,
  listKnowledgeRevisions,
  loadApprovedKnowledge,
  previewKnowledgeBlock,
  renderKnowledgeBlock,
  searchTokens,
  summarizeRevision,
  validateKnowledgeInput,
  type KnowledgeRow,
  type TeachExampleRow,
} from "../src/lib/server/zenitsu/knowledge";
import { publishInstruction, validateInstructionContent } from "../src/lib/server/zenitsu/instructions";

const conversationSrc = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");
const chatRouteSrc = readFileSync("src/app/api/zenitsu/chat/route.ts", "utf8");
const knowledgeRouteSrc = readFileSync("src/app/api/zenitsu/knowledge/route.ts", "utf8");
const instructionsRouteSrc = readFileSync("src/app/api/zenitsu/instructions/route.ts", "utf8");
const settingsPageSrc = readFileSync("src/app/(admin)/zenitsu/settings/page.tsx", "utf8");
const knowledgePageSrc = readFileSync("src/app/(admin)/zenitsu/knowledge/page.tsx", "utf8");
const migrationSrc = readFileSync("supabase/migrations/20261211140000_nextvo_zenitsu_knowledge.sql", "utf8");
const conversationAll = readFileSync("src/lib/server/zenitsu/conversation.ts", "utf8");
const knowledgeLibSrc = readFileSync("src/lib/server/zenitsu/knowledge.ts", "utf8");

function approvedEntry(partial: Partial<KnowledgeRow> = {}): KnowledgeRow {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    category: "business_info",
    title: "Opening hours",
    content: "We open 9am to 6pm, Monday to Saturday.",
    status: "approved",
    created_at: "2026-12-01T09:00:00Z",
    updated_at: "2026-12-10T09:00:00Z",
    ...partial,
  };
}

function approvedExample(partial: Partial<TeachExampleRow> = {}): TeachExampleRow {
  return {
    id: "00000000-0000-4000-8000-000000000002",
    question: "Do you deliver on Sundays?",
    preferred_answer: "We deliver Monday to Saturday; Sunday delivery is not available.",
    explanation: "Never promise a Sunday delivery slot — the riders do not work Sundays.",
    category: "delivery",
    status: "approved",
    created_at: "2026-12-01T09:00:00Z",
    updated_at: "2026-12-10T09:00:00Z",
    ...partial,
  };
}

/** Records table ops; lets tests assert what retrieval asked the database for. */
function recordingClient(result: { data: unknown; error: { message: string } | null } = { data: [], error: null }) {
  const log: Array<{ table: string; ops: string[] }> = [];
  const client = {
    from(table: string) {
      const rec = { table, ops: [] as string[] };
      log.push(rec);
      const qb: Record<string, unknown> = {};
      const chain = (op: string) => () => {
        rec.ops.push(op);
        return qb;
      };
      qb.select = (cols: string) => chain(`select:${cols}`)();
      qb.eq = (col: string, value: unknown) => chain(`eq:${col}=${String(value)}`)();
      qb.or = (clause: string) => chain(`or:${clause}`)();
      qb.order = (col: string) => chain(`order:${col}`)();
      qb.limit = (n: number) => chain(`limit:${n}`)();
      qb.insert = (values: unknown) => {
        rec.ops.push(`insert:${JSON.stringify(values).slice(0, 120)}`);
        return qb;
      };
      qb.update = (values: unknown) => {
        rec.ops.push(`update:${JSON.stringify(values).slice(0, 120)}`);
        return qb;
      };
      qb.upsert = (values: unknown) => {
        rec.ops.push(`upsert:${JSON.stringify(values).slice(0, 160)}`);
        return qb;
      };
      qb.single = () => chain("single")();
      qb.maybeSingle = () => chain("maybeSingle")();
      qb.then = (resolve: (v: unknown) => unknown, reject: (r: unknown) => unknown) =>
        Promise.resolve(result).then(resolve, reject);
      return qb;
    },
  };
  return { client: client as unknown as SupabaseClient, log };
}

describe("approval workflow", () => {
  it("allows exactly the legal transitions and refuses the rest", () => {
    assert.equal(canTransition("draft", "pending_approval"), true);
    assert.equal(canTransition("draft", "archived"), true);
    assert.equal(canTransition("pending_approval", "approved"), true);
    assert.equal(canTransition("pending_approval", "draft"), true);
    assert.equal(canTransition("approved", "archived"), true);
    assert.equal(canTransition("approved", "pending_approval"), true);
    assert.equal(canTransition("archived", "draft"), true);

    assert.equal(canTransition("draft", "approved"), false, "draft cannot skip approval");
    assert.equal(canTransition("archived", "approved"), false, "archived cannot skip back to approved");
    assert.equal(canTransition("approved", "draft"), false);
    assert.equal(canTransition("pending_approval", "archived"), false);
  });

  it("exposes exactly the four required statuses and ten categories", () => {
    assert.deepEqual([...KNOWLEDGE_STATUSES], ["draft", "pending_approval", "approved", "archived"]);
    assert.equal(KNOWLEDGE_CATEGORIES.length, 10);
  });

  it("validates inputs before any write", () => {
    assert.equal(validateKnowledgeInput({ category: "policies", title: "Refunds", content: "30 days." }).ok, true);
    assert.equal(validateKnowledgeInput({ category: "nope", title: "x", content: "y" }).ok, false);
    assert.equal(validateKnowledgeInput({ category: "policies", title: "", content: "y" }).ok, false);
    assert.equal(validateKnowledgeInput({ category: "policies", title: "x", content: "" }).ok, false);
    assert.equal(validateKnowledgeInput({ category: "policies", title: "x", content: "y".repeat(4001) }).ok, false);
  });
});

describe("retrieval is approved-only and structured", () => {
  it("filters on status=approved in SQL with sanitised token clauses", async () => {
    const { client, log } = recordingClient();
    await loadApprovedKnowledge(client, "Tell me about opening hours?! #tag");
    const rec = log.find((entry) => entry.table === "nextvo_zenitsu_knowledge");
    assert.ok(rec, "the knowledge table was queried");
    assert.ok(
      rec.ops.some((op) => op === "eq:status=approved"),
      "status filter is in SQL",
    );
    const orOp = rec.ops.find((op) => op.startsWith("or:")) ?? "";
    assert.ok(orOp.includes("title.ilike.%opening%"), "token search across title");
    assert.ok(orOp.includes("content.ilike.%hours%"), "token search across content");
    assert.ok(!orOp.includes("#") && !orOp.includes("!"), "punctuation never reaches the pattern");
    assert.ok(
      rec.ops.some((op) => op.startsWith("limit:")),
      "retrieval is capped",
    );
  });

  it("returns nothing for a message with no usable tokens", async () => {
    const { client, log } = recordingClient();
    const rows = await loadApprovedKnowledge(client, "?! ...");
    assert.deepEqual(rows, []);
    assert.equal(log.length, 0, "no query is even issued");
  });

  it("the renderer drops any non-approved row and truncates long content", () => {
    const block = renderKnowledgeBlock(
      [
        approvedEntry(),
        approvedEntry({ id: "00000000-0000-4000-8000-000000000009", status: "draft", title: "SECRET DRAFT" }),
        approvedEntry({ id: "00000000-0000-4000-8000-00000000000a", status: "archived", content: "old" }),
        approvedEntry({ id: "00000000-0000-4000-8000-00000000000b", content: "x".repeat(900) }),
      ],
      [
        approvedExample(),
        approvedExample({
          id: "00000000-0000-4000-8000-00000000000c",
          status: "pending_approval",
          explanation: "PENDING ONLY",
        }),
      ],
    );
    assert.ok(block.includes("Opening hours"), "approved entries render");
    assert.ok(!block.includes("SECRET DRAFT"), "draft rows never render");
    assert.ok(!block.includes("old"), "archived rows never render");
    assert.ok(!block.includes("PENDING ONLY"), "pending examples never render");
    assert.ok(block.includes("Do you deliver on Sundays?"), "approved examples render");
    assert.ok(!block.includes("x".repeat(700)), "content is truncated before it reaches the prompt");
    assert.ok(block.includes("NOT a database figure"), "the block says what it is not");
  });

  it("an empty selection renders nothing at all", () => {
    assert.equal(renderKnowledgeBlock([], []), "");
    assert.equal(renderKnowledgeBlock([approvedEntry({ status: "draft" })], []), "");
  });

  it("a failing knowledge read degrades to an empty block — never a failed turn", async () => {
    const failing = {
      from() {
        throw new Error("connection refused");
      },
    } as unknown as SupabaseClient;
    const block = await knowledgePromptBlock(failing, "what are your hours");
    assert.equal(block, "");
  });

  it("search tokens are lowercased, deduped, capped and min-length", () => {
    assert.deepEqual(searchTokens("What What are you doing?"), ["what", "are", "you", "doing"]);
    assert.equal(searchTokens("a an to in on at is it be we").length, 0, "short words are dropped");
    assert.equal(searchTokens("one two three four five six", 3).length, 3, "capped");
  });
});

describe("instruction protection", () => {
  it("refuses empty and oversized content with an explanation", () => {
    assert.equal(validateInstructionContent("").ok, false);
    assert.equal(validateInstructionContent("   ").ok, false);
    assert.equal(validateInstructionContent(null).ok, false);
    assert.equal(validateInstructionContent("x".repeat(2001)).ok, false);
    const ok = validateInstructionContent("  Always quote in naira.  ");
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.content, "Always quote in naira.", "trimmed before storage");
  });

  it("a refused publish writes nothing except its own failure audit", async () => {
    const { client, log } = recordingClient();
    await assert.rejects(() => publishInstruction(client, "user-1", ""), /cannot be empty/i);
    assert.ok(log.length > 0, "the failed attempt is audited");
    assert.ok(
      log.every((entry) => entry.table === "nextvo_zenitsu_audit"),
      "the ONLY write is the failure audit — no settings upsert, no version row",
    );
    assert.ok(
      log.every((entry) => entry.ops.every((op) => !op.startsWith("upsert:"))),
      "the live instructions row is untouched",
    );
  });

  it("rollback publishes the target version's content through the same path", async () => {
    const { client, log } = recordingClient({
      data: { id: "v1", content: "Older instructions.", status: "archived" },
      error: null,
    });
    // maybeSingle target read → then upsert + version ops share the same recorder.
    const result = await publishInstruction(client, "user-1", "Older instructions.", {
      rollbackFromVersionId: "v1",
      detail: { rolled_back_to: "v1" },
    });
    assert.equal(result.content, "Older instructions.");
    const upsert = log.find((entry) => entry.ops.some((op) => op.startsWith("upsert:")));
    assert.ok(upsert, "the settings row was written");
    assert.ok(
      upsert.ops.some((op) => op.includes("Older instructions.")),
      "the live value carries the rolled-back content",
    );
    assert.ok(
      log.some((entry) => entry.ops.some((op) => op.includes("instruction_rollback"))),
      "the audit row records a rollback",
    );
  });
});

describe("routes and surfaces are admin-only and audited", () => {
  it("both routes gate on requireAdmin", () => {
    assert.ok(knowledgeRouteSrc.includes("requireAdmin()"), "knowledge route gated");
    assert.ok(instructionsRouteSrc.includes("requireAdmin()"), "instructions route gated");
    assert.ok(knowledgeRouteSrc.includes("auditKnowledge"), "knowledge mutations are audited");
  });

  it("customer messages have no write path to knowledge or instructions", () => {
    assert.ok(!conversationAll.includes('from("nextvo_zenitsu_knowledge"'), "conversation never touches the table");
    assert.ok(!conversationAll.includes('from("nextvo_zenitsu_teach_examples"'), "conversation never touches examples");
    assert.ok(
      !conversationAll.includes('from("nextvo_zenitsu_instruction_versions"'),
      "conversation never touches instruction versions",
    );
    assert.ok(!chatRouteSrc.includes("nextvo_zenitsu_instruction"), "the chat route cannot write instructions");
    assert.ok(!chatRouteSrc.includes("nextvo_zenitsu_knowledge"), "the chat route cannot write knowledge");
    assert.ok(conversationSrc.includes("knowledgePromptBlock"), "retrieval is wired into every turn");
  });

  it("the settings save records a version when the live text changes", () => {
    assert.ok(settingsPageSrc.includes('from("nextvo_zenitsu_instruction_versions")'), "history insert exists");
    assert.ok(settingsPageSrc.includes("savedInstructionsRef"), "only changed text versions a row");
    assert.ok(settingsPageSrc.includes("historyNote"), "a history failure is reported, not hidden");
  });

  it("the knowledge page is wired to both APIs and states fine-tuning honestly", () => {
    const flat = knowledgePageSrc.replace(/\s+/g, " ");
    assert.ok(knowledgePageSrc.includes("fetch(`/api/zenitsu/knowledge?"), "reads the knowledge API");
    assert.ok(knowledgePageSrc.includes('fetch("/api/zenitsu/instructions")'), "reads the instructions API");
    assert.ok(knowledgePageSrc.includes('action: "transition"'), "status transitions go through the API");
    assert.ok(knowledgePageSrc.includes('action: "publish"'), "publish goes through the API");
    assert.ok(knowledgePageSrc.includes('action: "rollback"'), "rollback goes through the API");
    assert.ok(flat.includes("Fine-tuning:"), "fine-tuning section exists");
    assert.ok(flat.includes("no job will ever be shown as started or complete"), "no fake training jobs");
    assert.ok(!knowledgePageSrc.includes("process.env"), "no environment access in the browser");
  });
});

describe("migration file", () => {
  it("creates the four tables with the required status and category checks", () => {
    for (const table of [
      "nextvo_zenitsu_knowledge",
      "nextvo_zenitsu_knowledge_revisions",
      "nextvo_zenitsu_teach_examples",
      "nextvo_zenitsu_instruction_versions",
    ]) {
      assert.ok(migrationSrc.includes(`create table if not exists public.${table}`), `creates ${table}`);
    }
    assert.ok(migrationSrc.includes("'draft', 'pending_approval', 'approved', 'archived'"), "the four statuses");
    assert.ok(migrationSrc.includes("'business_info'"), "category check present");
    assert.ok(migrationSrc.includes("enable row level security"), "RLS enabled");
    assert.ok((migrationSrc.match(/public\.nextvo_is_admin\(\)/g) ?? []).length >= 8, "every policy is admin-gated");
    assert.ok(migrationSrc.includes("revoke all"), "anon is revoked");
    assert.ok(!migrationSrc.includes("create extension vector"), "no vector extension is introduced");
    assert.ok(migrationSrc.includes("FILE ONLY"), "the file states it is not applied");
  });
});

describe("G3/G4 — revision history and retrieval preview", () => {
  it("revisions are read-only: select/eq/order/limit only, never a write", async () => {
    const rows = [
      {
        id: "00000000-0000-4000-8000-000000000010",
        title: "Refunds",
        content: "30 days with receipt.",
        status: "approved",
        edited_by: "00000000-0000-4000-8000-0000000000aa",
        edited_at: "2026-12-10T10:00:00Z",
      },
    ];
    const { client, log } = recordingClient({ data: rows, error: null });
    const revisions = await listKnowledgeRevisions(client, "00000000-0000-4000-8000-000000000001");
    assert.equal(revisions.length, 1);
    const ops = log.flatMap((entry) => entry.ops);
    assert.ok(
      ops.some((op) => op.startsWith("select:")),
      "reads the revisions table",
    );
    assert.ok(
      ops.some((op) => op.startsWith("eq:knowledge_id=")),
      "filters to one entry",
    );
    assert.ok(
      ops.some((op) => op.startsWith("order:edited_at")),
      "ordered by when",
    );
    assert.ok(
      ops.some((op) => op.startsWith("limit:")),
      "bounded",
    );
    for (const op of ops) {
      assert.ok(/^(select:|eq:|order:|limit:)/.test(op), `the history path must never write — found ${op}`);
    }
    // The function body itself contains no write verb.
    const body = knowledgeLibSrc.slice(
      knowledgeLibSrc.indexOf("export async function listKnowledgeRevisions"),
      knowledgeLibSrc.indexOf("export type RevisionSummary"),
    );
    assert.ok(!body.includes(".insert(") && !body.includes(".update(") && !body.includes(".delete("));
  });

  it("the route exposes revisions and preview as admin read-only actions", () => {
    assert.ok(knowledgeRouteSrc.includes('"revisions"'), "revisions action exists");
    assert.ok(knowledgeRouteSrc.includes('"preview"'), "preview action exists");
    assert.ok(knowledgeRouteSrc.includes("listKnowledgeRevisions("), "route calls the reader");
    assert.ok(knowledgeRouteSrc.includes("previewKnowledgeBlock("), "route calls the preview");
    assert.ok(knowledgeRouteSrc.includes("me:"), "the viewer can label the current admin");
    assert.ok(knowledgeRouteSrc.includes("meEmail"), "…with their email when known");
    assert.ok(!knowledgeRouteSrc.includes("gateway"), "no model call anywhere in this route");
    assert.ok(knowledgeRouteSrc.includes("requireAdmin()"), "still admin-gated");
  });

  it("summarizeRevision reports exact changes, and honest nulls for the first revision", () => {
    const first = { title: "Refunds", content: "30 days.", status: "approved" as const };
    const summary = summarizeRevision(first, null);
    assert.equal(summary.titleChanged, false);
    assert.equal(summary.contentChanged, false);
    assert.equal(summary.statusChanged, false);
    assert.equal(summary.fromStatus, null);
    assert.equal(summary.fromContentChars, null);

    const changed = summarizeRevision(
      { title: "Refund policy", content: "30 days with receipt.", status: "approved" },
      first,
    );
    assert.equal(changed.titleChanged, true);
    assert.equal(changed.contentChanged, true);
    assert.equal(changed.statusChanged, false);
    assert.equal(changed.fromContentChars, 8);
    assert.equal(changed.toContentChars, 21);

    const identical = summarizeRevision(first, first);
    assert.equal(identical.contentChanged, false, "identical content is not reported as a change");
    assert.equal(identical.titleChanged, false);
  });

  it("preview renders the real approved block through the same loaders — no model, no invention", async () => {
    const rows = [
      {
        ...approvedEntry(),
        question: "Do you deliver on Sundays?",
        preferred_answer: "No.",
        explanation: "Never promise Sunday.",
      },
    ];
    const { client } = recordingClient({ data: rows, error: null });
    const preview = await previewKnowledgeBlock(client, "opening hours monday");
    assert.deepEqual(preview.tokens, ["opening", "hours", "monday"], "the real search tokens are returned");
    assert.equal(preview.entries.length, 1);
    assert.equal(preview.examples.length, 1);
    // The block is the renderer's own output — byte-identical to a turn-time injection.
    const [entries, examples] = [rows.map((row) => row as KnowledgeRow), rows.map((row) => row as TeachExampleRow)];
    assert.equal(preview.block, renderKnowledgeBlock(entries, examples));
    assert.ok(preview.block.includes("Owner-approved knowledge"), "the real header, not a paraphrase");
    assert.ok(preview.block.includes("NOT a database figure"), "the honesty guard travels with it");
  });

  it("preview with nothing approved to match returns an empty block, never filler", async () => {
    const { client } = recordingClient({ data: [], error: null });
    const preview = await previewKnowledgeBlock(client, "completely unrelated words");
    assert.equal(preview.block, "", "no match means nothing injected — not a invented stub");
    assert.equal(preview.entries.length, 0);
    assert.equal(preview.examples.length, 0);
  });

  it("preview surfaces read failures instead of pretending nothing matched", async () => {
    const { client } = recordingClient({ data: null, error: { message: "permission denied" } });
    await assert.rejects(() => previewKnowledgeBlock(client, "anything"), /permission denied/);
  });

  it("the knowledge page wires the history viewer and the retrieval preview", () => {
    assert.ok(knowledgePageSrc.includes('action: "revisions"'), "page fetches history");
    assert.ok(knowledgePageSrc.includes('action: "preview"'), "page fetches previews");
    assert.ok(knowledgePageSrc.includes("Revision history"), "history viewer section exists");
    assert.ok(knowledgePageSrc.includes("Test knowledge retrieval"), "preview tool exists");
    assert.ok(knowledgePageSrc.includes("summarizeRevision"), "diff summary comes from the shared pure helper");
    assert.ok(
      knowledgePageSrc.replace(/\s+/g, " ").includes("No model call, no invented answer"),
      "the tool states its honesty contract",
    );
    assert.ok(!knowledgePageSrc.includes("process.env"), "no environment access in the browser");
  });
});
