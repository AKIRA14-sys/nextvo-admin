/**
 * Part 7 — analytics from ACTUAL logged data: the aggregation is pure and tested
 * against real row shapes; the API is admin-gated, read-only, filter-driven, capped
 * and honest about unavailable metrics (fallback columns pending migration, tokens
 * never captured); the dashboard section renders only what the API returns.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { summariseUsage, type UsageRow } from "../src/lib/server/ai/analytics";

const routeSrc = readFileSync("src/app/api/ai/usage/route.ts", "utf8");
const pageSrc = readFileSync("src/app/(admin)/ai-management/page.tsx", "utf8");
const usageSrc = readFileSync("src/lib/server/ai/usage.ts", "utf8");
const gatewaySrc = readFileSync("src/lib/server/ai/gateway.ts", "utf8");
const migrationSrc = readFileSync("supabase/migrations/20261211130000_nextvo_ai_usage_observability.sql", "utf8");

function row(partial: Partial<UsageRow>): UsageRow {
  return {
    task: "conversation",
    provider: "nvidia",
    model: "nemotron",
    ok: true,
    failure: null,
    status: null,
    latency_ms: 100,
    created_at: "2026-12-11T10:00:00Z",
    fallback_used: null,
    requested_model: null,
    ...partial,
  };
}

describe("summariseUsage — every number comes from the rows", () => {
  it("computes totals, success rate inputs and average latency", () => {
    const summary = summariseUsage([
      row({ ok: true, latency_ms: 100 }),
      row({ ok: true, latency_ms: 200 }),
      row({ ok: false, latency_ms: 300, failure: "timeout" }),
    ]);
    assert.equal(summary.totals.attempts, 3);
    assert.equal(summary.totals.successes, 2);
    assert.equal(summary.totals.failures, 1);
    assert.equal(summary.totals.avg_latency_ms, 200);
  });

  it("groups by task, provider and model with per-group failure counts", () => {
    const summary = summariseUsage([
      row({ task: "conversation", provider: "nvidia", model: "a", ok: true, latency_ms: 100 }),
      row({ task: "conversation", provider: "nvidia", model: "a", ok: false, latency_ms: 300, failure: "timeout" }),
      row({ task: "briefing", provider: "gemini", model: "b", ok: true, latency_ms: 50 }),
    ]);
    const conversation = summary.by_task.find((entry) => entry.task === "conversation")!;
    assert.equal(conversation.attempts, 2);
    assert.equal(conversation.failures, 1);
    assert.equal(conversation.avg_latency_ms, 200);
    const modelA = summary.by_model.find((entry) => entry.model === "a")!;
    assert.equal(modelA.failures, 1);
    assert.equal(modelA.top_failure, "timeout", "the most common real failure is named");
    assert.equal(summary.by_provider.length, 2);
  });

  it("an empty log is zeroes and empty groups — never a fabricated figure", () => {
    const summary = summariseUsage([]);
    assert.deepEqual(summary.totals, {
      attempts: 0,
      successes: 0,
      failures: 0,
      avg_latency_ms: 0,
      fallbacks: 0,
      fallback_available: false,
    });
    assert.equal(summary.by_model.length, 0);
    assert.equal(summary.recent.length, 0);
  });

  it("reports fallbacks only when the column actually exists — unavailable is not zero", () => {
    const withColumn = summariseUsage([row({ fallback_used: true }), row({ fallback_used: false })], {
      fallbackAvailable: true,
    });
    assert.equal(withColumn.totals.fallbacks, 1);

    const withoutColumn = summariseUsage([row({ fallback_used: null })], { fallbackAvailable: false });
    assert.equal(withoutColumn.totals.fallbacks, 0);
    assert.equal(withoutColumn.totals.fallback_available, false, "the flag distinguishes n/a from a real zero");
  });

  it("sorts recent activity newest-first and caps it", () => {
    const rows = [
      row({ created_at: "2026-12-11T09:00:00Z", model: "old" }),
      row({ created_at: "2026-12-11T11:00:00Z", model: "new" }),
      row({ created_at: "2026-12-11T10:00:00Z", model: "mid" }),
    ];
    const summary = summariseUsage(rows, { recentLimit: 2 });
    assert.deepEqual(
      summary.recent.map((entry) => entry.model),
      ["new", "mid"],
      "newest first, capped at the limit",
    );
    assert.equal(summary.recent[0].outcome, "ok");
    assert.equal(summary.totals.attempts, 3, "totals still cover every row, not just the recent slice");
  });

  it("keeps requested-vs-actual and outcome labels on recent rows", () => {
    const summary = summariseUsage([
      row({ ok: false, failure: "provider_error", requested_model: "bolt", model: "lightning" }),
    ]);
    const recent = summary.recent[0];
    assert.equal(recent.outcome, "failed");
    assert.equal(recent.requested_model, "bolt");
    assert.equal(recent.model, "lightning");
    assert.equal(recent.failure, "provider_error");
  });
});

describe("/api/ai/usage — read-only, filtered, honest", () => {
  it("is admin-gated and never writes", () => {
    assert.ok(routeSrc.includes("isAuthorizedAdmin"), "admin gate");
    assert.ok(!routeSrc.includes(".insert("), "no inserts");
    assert.ok(!routeSrc.includes(".update("), "no updates");
    assert.ok(!routeSrc.includes(".delete("), "no deletes");
    assert.ok(!routeSrc.includes(".upsert("), "no upserts");
  });

  it("pushes every filter into SQL rather than filtering after the fact", () => {
    for (const fragment of [
      'eq("provider"',
      'eq("model"',
      'eq("task"',
      'eq("ok"',
      'gte("created_at"',
      'lte("created_at"',
    ]) {
      assert.ok(routeSrc.includes(fragment), `filter pushed: ${fragment}`);
    }
  });

  it("caps the scan and says so instead of implying a full-history aggregate", () => {
    assert.ok(routeSrc.includes("const MAX_ROWS = 2000"), "the cap exists");
    assert.ok(routeSrc.includes("capped: exactTotal > rows.length"), "the response reports when it capped");
    assert.ok(routeSrc.includes("scanned: rows.length"), "the response reports what was scanned");
  });

  it("degrades to base columns when the observability migration is absent", () => {
    assert.ok(routeSrc.includes("fallbackAvailable = false"), "the flag flips honestly");
    assert.ok(routeSrc.includes("const BASE ="), "a base-column query exists");
    assert.ok(
      routeSrc.includes("/column|schema|does not exist|fallback_used|requested_model/i"),
      "missing-column errors are recognised before degrading",
    );
    assert.ok(routeSrc.includes("never papered over with an empty dashboard"), "other errors surface honestly");
  });

  it("states that tokens are unavailable rather than reporting a zero", () => {
    assert.ok(routeSrc.includes("Token counts are not captured"), "the note exists in the API");
    assert.ok(routeSrc.includes("unavailable, not zero"), "unavailable is never zero");
  });
});

describe("logging carries the observability fields", () => {
  it("every attempt records turn id, requested model, attempt index and fallback", () => {
    const recordBlocks = gatewaySrc.match(/void sink\.record\(\{[\s\S]*?\}\);/g) ?? [];
    assert.equal(recordBlocks.length, 2, "both the chat runner and the stream runner record");
    for (const block of recordBlocks) {
      assert.ok(block.includes("turnId"), "turn id recorded");
      assert.ok(block.includes("requestedModel: requestedChoice?.id"), "requested model recorded");
      assert.ok(block.includes("attemptIndex: attempts.length"), "attempt index recorded");
      assert.ok(block.includes("fallbackUsed: attempts.length > 1"), "fallback flag recorded");
    }
    assert.ok(gatewaySrc.includes("crypto.randomUUID()"), "one turn id per generate call");
  });

  it("the sink retries the base insert when the columns do not exist yet", () => {
    assert.ok(usageSrc.includes("turn_id: entry.turnId"), "enriched insert");
    assert.ok(usageSrc.includes('await supabase.from("nextvo_ai_usage").insert(base)'), "base retry exists");
    assert.ok(usageSrc.includes("logging never stops"), "the degradation is documented");
  });

  it("the migration file adds exactly the columns the code writes", () => {
    for (const column of [
      "turn_id uuid",
      "requested_provider text",
      "requested_model text",
      "attempt_index integer",
      "fallback_used boolean",
    ]) {
      assert.ok(migrationSrc.includes(column), `migration adds ${column}`);
    }
    assert.ok(migrationSrc.includes("add column if not exists"), "idempotent");
  });
});

describe("the dashboard section renders only API data", () => {
  const flat = pageSrc.replace(/\s+/g, " ");

  it("fetches /api/ai/usage with the selected filters", () => {
    assert.ok(pageSrc.includes("fetch(`/api/ai/usage"), "the usage endpoint is called");
    assert.ok(pageSrc.includes('params.set("provider"'), "provider filter wired");
    assert.ok(pageSrc.includes('params.set("task"'), "task filter wired");
    assert.ok(pageSrc.includes('params.set("outcome"'), "outcome filter wired");
    assert.ok(pageSrc.includes('params.set("from"'), "date filter wired");
  });

  it("shows n/a for unavailable fallbacks and explains the cap", () => {
    assert.ok(flat.includes("shown as n/a, not as zero"), "unavailable ≠ zero in the UI");
    assert.ok(flat.includes("Aggregates cover the most recent"), "the cap is surfaced");
    assert.ok(pageSrc.includes("{usage.note}"), "the API's honest note (tokens unavailable, etc.) is rendered");
  });

  it("renders stat cards and tables from state, with an honest empty state", () => {
    assert.ok(pageSrc.includes("usage.summary.totals.attempts"), "attempts come from the API payload");
    assert.ok(pageSrc.includes("No logged attempts match these filters."), "empty state, no invented rows");
    assert.ok(pageSrc.includes("Usage &amp; reliability (from logged data)"), "section title states the source");
  });
});
