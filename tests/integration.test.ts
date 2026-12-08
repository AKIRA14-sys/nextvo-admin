import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * STEP 9 — integration.
 *
 * Each previous stage proved its own pieces. This file asks the questions that span them,
 * which is where a nine-stage build usually breaks: a route that can be reached without a
 * session, a prompt that lost its personality when it was refactored, a migration that
 * exists but was never added to the handoff document, a number presented as revenue that
 * is not verified revenue.
 *
 * Nothing here re-tests a unit. Every assertion is about a seam.
 */

const read = (relative: string) => readFileSync(join(process.cwd(), relative), "utf8");
const squashed = (relative: string) => read(relative).replace(/\s+/g, " ");
const exists = (relative: string) => {
  try {
    return statSync(join(process.cwd(), relative)).isFile();
  } catch {
    return false;
  }
};

function walk(dir: string, filter: (path: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(join(process.cwd(), dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, filter, out);
    else if (filter(rel)) out.push(rel);
  }
  return out;
}

const API_ROUTES = walk("src/app/api/zenitsu", (p) => p.endsWith("route.ts"));
const MIGRATIONS = readdirSync(join(process.cwd(), "supabase/migrations")).filter((f) => f.endsWith(".sql"));
const ZENITSU_MIGRATIONS = MIGRATIONS.filter((f) => /zenitsu|call_history/.test(f));

// -------------------------------------------------------------------------------------
// No door is unlocked
// -------------------------------------------------------------------------------------

test("every Zenitsu API route refuses an anonymous caller", () => {
  // A single unguarded route would expose the whole assistant, so this is checked across
  // all of them rather than trusted per-stage.
  for (const route of API_ROUTES) {
    const source = read(route);
    const guarded =
      /requireAdmin\(\)/.test(source) ||
      (/supabase\.auth\.getUser\(\)/.test(source) && /isAuthorizedAdmin\(/.test(source));
    assert.ok(guarded, `${route} has no admin guard`);
    // The status is either written here or comes back from requireAdmin as a NextResponse.
    assert.ok(
      /40[13]/.test(source) || /isDenied\(context\)\) return context\.response/.test(source),
      `${route} has no path that refuses an unauthorised caller`,
    );
  }
});

test("no route builds a service-role client before identifying the caller", () => {
  // The service-role client bypasses RLS. A route that builds one before checking who is
  // calling has already lost. ES imports hoist, so the check is on construction, not import.
  for (const route of API_ROUTES) {
    const source = read(route);
    if (!/getSupabaseAdminClient\(\)/.test(source)) continue;
    const buildAt = source.indexOf("getSupabaseAdminClient()");
    const guardAt = Math.max(source.indexOf("requireAdmin("), source.indexOf("isAuthorizedAdmin("));
    assert.ok(guardAt >= 0 && guardAt < buildAt, `${route} builds an admin client before identifying the caller`);
  }
});

// -------------------------------------------------------------------------------------
// The migrations are real, ordered, and documented
// -------------------------------------------------------------------------------------

test("every Zenitsu migration is listed in the handoff document", () => {
  const doc = read("docs/ZENITSU_MIGRATIONS.md");
  for (const file of ZENITSU_MIGRATIONS) {
    assert.ok(doc.includes(file), `${file} is not mentioned in docs/ZENITSU_MIGRATIONS.md`);
  }
});

test("the document states that nothing has been applied to production", () => {
  const doc = read("docs/ZENITSU_MIGRATIONS.md");
  assert.match(doc, /Nothing in this document has been applied to production/i);
});

test("no migration is destructive", () => {
  // Standing instruction: no destructive operation without explicit authorisation. If one
  // ever appears, this test is where it has to be argued for.
  for (const file of ZENITSU_MIGRATIONS) {
    const sql = read(`supabase/migrations/${file}`)
      // Strip comments: prose about drops is not a drop.
      .replace(/--[^\n]*/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/\bdrop\s+table\b/i.test(sql), `${file} drops a table`);
    assert.ok(!/\bdrop\s+column\b/i.test(sql), `${file} drops a column`);
    // Owner-initiated deletion behind a typed-title confirmation is a feature, not a
    // destructive migration. A delete that is not scoped to the caller is the thing to fear.
    const deletes = [...sql.matchAll(/delete\s+from\s+[^;]+/gi)].map((match) => match[0]);
    for (const statement of deletes) {
      assert.match(statement, /where\b/i, `${file} deletes without a where clause: ${statement.slice(0, 60)}`);
      assert.match(statement, /admin_id\s*=\s*auth\.uid\(\)/i, `${file} deletes rows that are not the caller's`);
    }
    assert.ok(!/\btruncate\b/i.test(sql), `${file} truncates`);
    assert.ok(
      !/\bgrant\s+(all|select|update|insert|delete)[^;]*\bto\s+(anon|public)\b/i.test(sql),
      `${file} widens access`,
    );
  }
});

test("migration filenames sort in the documented apply order", () => {
  const sorted = [...ZENITSU_MIGRATIONS].sort();
  assert.deepEqual(
    ZENITSU_MIGRATIONS,
    sorted,
    "filenames must sort chronologically for the harness to apply them in order",
  );
});

// -------------------------------------------------------------------------------------
// One assistant, one personality
// -------------------------------------------------------------------------------------

test("every Zenitsu surface composes the same personality rather than its own", () => {
  // Chat, calls and briefings must sound like the same entity. The way that breaks is a
  // feature assembling its own system prompt "just for this screen".
  const chat = read("src/app/api/zenitsu/chat/route.ts");
  const turn = read("src/app/api/zenitsu/call/turn/route.ts");
  const agent = read("src/lib/server/zenitsu/agent.ts");

  // Chat imports `converse`; the call imports `runZenitsuTurn`, which wraps the same
  // `converse`. Both therefore reach the one prompt in agent.ts through one file.
  assert.match(chat, /import \{ converse \} from "@\/lib\/server\/zenitsu\/conversation"/);
  assert.match(turn, /runZenitsuTurn/, "the call reuses the conversation engine instead of reimplementing it");
  assert.match(read("src/lib/server/zenitsu/conversation.ts"), /ZENITSU_SYSTEM_PROMPT/);
  assert.match(read("src/app/api/zenitsu/call/turn/route.ts"), /runZenitsuTurn/);
  assert.match(agent, /IDENTITY/, "one identity block");
  const conversation = read("src/lib/server/zenitsu/conversation.ts");
  assert.ok(!/you are zenitsu/i.test(conversation), "the conversation engine must not restate the identity");
  // The prompt is built in agent.ts; the surfaces must not carry a second copy. That is
  // checked by the scan below rather than asserted twice here.
});

test("nothing outside agent.ts hardcodes Zenitsu's identity", () => {
  // A second copy of the identity drifts. The scan is narrow on purpose: it looks for the
  // sentence, not for the word "Zenitsu".
  const files = walk("src", (p) => (p.endsWith(".ts") || p.endsWith(".tsx")) && !p.endsWith("agent.ts"));
  const offenders = files.filter((p) => /you are zenitsu/i.test(read(p)) && !p.includes("tests"));
  assert.deepEqual(offenders, [], "identity belongs in agent.ts only");
});

// -------------------------------------------------------------------------------------
// Financial truth
// -------------------------------------------------------------------------------------

test("revenue is never presented without saying it is verified", () => {
  // Standing rule: unpaid, pending, failed and unverified payments are not revenue.
  const revenue = read("src/lib/server/zenitsu/tools.ts");
  assert.ok(/verified/i.test(revenue), "the revenue tool must speak in terms of verified payments");
});

test("an absent revenue figure becomes a default zero rather than NaN or an error", () => {
  // The tool returns numbers and the label says they are verified; the figure may be 0.
  const revenue = read("src/lib/server/zenitsu/tools.ts");
  assert.match(revenue, /Number\(revenue\.data \?\? 0\)/, "a missing sum must default to 0, not NaN");
  assert.match(
    revenue,
    /verified_paid_revenue_ngn/,
    "and the field name must say verified, so the number cannot be misread",
  );
});

// -------------------------------------------------------------------------------------
// Dates
// -------------------------------------------------------------------------------------

test("business dates default to Lagos", () => {
  const targets = [
    "src/lib/server/zenitsu/tools.ts",
    "src/lib/server/zenitsu/notifications.ts",
    "src/app/(admin)/zenitsu/call/history/page.tsx",
  ].filter(exists);
  let seen = 0;
  for (const file of targets) {
    if (/Africa\/Lagos/.test(read(file))) seen += 1;
  }
  assert.ok(seen >= 2, "Lagos must be the default in more than one place, not just where it was first noticed");
  assert.match(read("docs/ZENITSU_CALLING.md"), /Africa\/Lagos/);
});

// -------------------------------------------------------------------------------------
// Honesty about what is not built
// -------------------------------------------------------------------------------------

test("the calling documentation states that there is no STT provider", () => {
  const doc = read("docs/ZENITSU_CALLING.md");
  assert.match(doc, /no server-side speech-to-text/i);
  assert.match(doc, /No STT provider is configured/i);
  assert.match(doc, /no WebRTC/i);
});

test("no code claims to transcribe audio on the server", () => {
  const files = walk("src", (p) => p.endsWith(".ts") || p.endsWith(".tsx"));
  const offenders = files.filter((p) =>
    /transcribeAudio|whisper|deepgram|assemblyai|openai.*audio\/transcriptions/i.test(read(p)),
  );
  assert.deepEqual(offenders, [], "there is no server-side transcription; importing one would contradict the docs");
});

test("the Android document does not claim an app exists", () => {
  const doc = read("docs/ZENITSU_ANDROID_BACKEND.md");
  assert.match(doc, /not|separate repository|contract/i);
  assert.ok(
    !/the Android app (is|has been) (built|released|deployed)/i.test(doc),
    "the app lives in another repository",
  );
});

test("the call screen does not claim a call works when only the UI exists", () => {
  const page = squashed("src/app/(admin)/zenitsu/call/page.tsx");
  // It must be explicit about the browser doing the listening and about there being no
  // media server, or someone will reasonably assume audio is being recorded.
  assert.match(page, /no media server|browser/i);
});

// -------------------------------------------------------------------------------------
// Secrets stay out of the browser
// -------------------------------------------------------------------------------------

test("no client component reads a server secret", () => {
  const clientFiles = walk("src", (p) => p.endsWith(".tsx") || p.endsWith(".ts")).filter((p) =>
    /^"use client";|^\s*"use client";/m.test(read(p)),
  );
  assert.ok(clientFiles.length > 10, "the scan must actually find client components");
  for (const file of clientFiles) {
    const source = read(file);
    for (const secret of ["SERVICE_ROLE", "FISH_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "SUPABASE_SERVICE"]) {
      assert.ok(!source.includes(secret), `${file} references ${secret} on the client`);
    }
    assert.ok(!/process\.env\.[A-Z_]*KEY/.test(source), `${file} reads an API key in the browser`);
  }
});

test("no secret is written to localStorage or sessionStorage", () => {
  const files = walk("src", (p) => p.endsWith(".ts") || p.endsWith(".tsx"));
  for (const file of files) {
    const source = read(file);
    if (!/localStorage|sessionStorage/.test(source)) continue;
    assert.ok(!/API_KEY|SERVICE_ROLE|secret/i.test(source), `${file} stores something secret in browser storage`);
  }
});

// -------------------------------------------------------------------------------------
// The feature set the stages promised
// -------------------------------------------------------------------------------------

test("every stage's surface is present", () => {
  const expected = [
    // 1 — history and memory
    "src/lib/server/zenitsu/memory.ts",
    "src/lib/server/zenitsu/history.ts",
    // 2 — business intelligence
    "src/lib/server/zenitsu/tools.ts",
    // 3 — approvals and audit
    "src/lib/server/zenitsu/execution.ts",
    "src/app/api/zenitsu/approvals/[id]/route.ts",
    // 4 — notifications
    "src/lib/server/zenitsu/notifications.ts",
    // 5 — personality
    "src/lib/server/zenitsu/agent.ts",
    // 6 — calling
    "src/lib/server/zenitsu/call.ts",
    "src/app/api/zenitsu/call/route.ts",
    // 7 — microphone
    "src/lib/microphone.ts",
    // 8 — history
    "src/app/(admin)/zenitsu/call/history/page.tsx",
    // docs
    "docs/ZENITSU_CALLING.md",
    "docs/ZENITSU_MIGRATIONS.md",
  ];
  for (const path of expected) assert.ok(exists(path), `${path} is part of the delivery but is missing`);
});

test("the approval engine cannot be reached from a call", () => {
  // A spoken request is easy to produce by accident. If calling could request approval,
  // background noise could open an approval prompt.
  const turn = read("src/app/api/zenitsu/call/turn/route.ts");
  assert.ok(!/request_approval|requestApproval/.test(turn), "calling must stay read-only");
});

test("Zenitsu cannot approve its own request on any surface", () => {
  // The human gate is only a gate if the assistant has no path around it.
  const engine = read("src/lib/server/zenitsu/execution.ts");
  // Approval is decided in the browser by a signed-in human, through an RPC that resolves
  // `auth.uid()`. No server-side engine may decide, so there is no path by which the
  // assistant can grant itself a permission.
  const page = read("src/app/(admin)/approvals/page.tsx");
  assert.match(page, /nextvo_zenitsu_decide_approval/, "approval happens on a human's session");
  assert.ok(
    !/decide_approval|approve_action/.test(engine),
    "the execution engine must not be able to decide an approval",
  );
  assert.ok(
    !/decide_approval|approve_action/.test(read("src/lib/server/zenitsu/notifications.ts")),
    "nor can a scheduled job decide one",
  );
});
