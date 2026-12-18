/**
 * Part 5 (control centre) + Part 8 (security surface): the /ai-management page and
 * its read-only API are wired to real endpoints, report honest provider states from
 * real configuration, expose no secret material, keep the nav unbroken, and label
 * unsupported capabilities (fine-tuning, key editing) instead of pretending.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { adminNav } from "../src/lib/admin-nav";

const pageSrc = readFileSync("src/app/(admin)/ai-management/page.tsx", "utf8");
/** Prettier re-wraps JSX text across lines; assertions on prose use the flattened form. */
const flatPage = pageSrc.replace(/\s+/g, " ");
const apiSrc = readFileSync("src/app/api/ai/management/route.ts", "utf8");
const modelsRouteSrc = readFileSync("src/app/api/ai/models/route.ts", "utf8");

describe("navigation", () => {
  it("AI Management is a unique nav entry in the ASSISTANT group", () => {
    const item = adminNav.find((entry) => entry.href === "/ai-management");
    assert.ok(item, "the nav entry exists");
    assert.equal(item.label, "AI Management");
    assert.equal(item.group, "ASSISTANT");
    const hrefs = adminNav.map((entry) => entry.href);
    assert.equal(new Set(hrefs).size, hrefs.length, "hrefs stay unique");
  });
});

describe("GET /api/ai/management — honest states, no secrets", () => {
  it("is admin-gated and reads configuration through the shared helpers", () => {
    assert.ok(apiSrc.includes("isAuthorizedAdmin"), "admin gate present");
    assert.ok(apiSrc.includes("availableProviders(env)"), "key presence comes from the shared helper");
    assert.ok(apiSrc.includes("paidModelsAllowed(env)"), "paid gating is read, not assumed");
    assert.ok(apiSrc.includes("isEligible(model,"), "per-task eligibility uses the gateway's own function");
  });

  it("reports the four provable provider states and never invents an error state", () => {
    for (const status of ["connected", "missing_config", "disabled", "unavailable"]) {
      assert.ok(apiSrc.includes(`"${status}"`), `status ${status} is computed`);
    }
    assert.ok(!apiSrc.includes('"error"'), "no fabricated error state without a live failing check");
    assert.ok(
      apiSrc.includes("at least one model is runnable right now"),
      "connected is defined honestly in the payload note",
    );
  });

  it("emits only booleans about keys — never a key name's value or material", () => {
    assert.ok(!apiSrc.includes("apiKey"), "no apiKey field in the route");
    assert.ok(!apiSrc.includes("API_KEY"), "no environment variable name is echoed into the payload");
    assert.ok(apiSrc.includes("hasKey"), "key presence is a boolean");
    assert.ok(apiSrc.includes("Key values never leave this server"), "the payload says so explicitly");
  });

  it("returns the assignment including the strict flag", () => {
    assert.ok(apiSrc.includes("assignment"), "assignment is returned");
    assert.ok(apiSrc.includes("strict: parsed.strict"), "strict comes from the stored row");
  });
});

describe("the control-centre page — wired, honest, responsive", () => {
  it("uses the required title and breadcrumb", () => {
    assert.ok(flatPage.includes("Zenitsu AI Control Centre"), "section title");
    assert.ok(flatPage.includes("Admin Dashboard → AI Management"), "breadcrumb");
  });

  it("reads live state from the management API and writes only through /api/ai/models", () => {
    assert.ok(pageSrc.includes('fetch("/api/ai/management")'), "reads the management API");
    const posts = pageSrc.match(/fetch\("\/api\/ai\/models"/g) ?? [];
    assert.ok(posts.length >= 2, "the test runner and the shared save helper both use the models API");
    assert.ok(pageSrc.includes('action: "test"'), "playground uses the real test action");
    assert.ok(pageSrc.includes('action: "save"'), "assignment uses the real save action");
    assert.ok(pageSrc.includes('action: "revert"'), "revert uses the real action");
    assert.ok(pageSrc.includes('task: "conversation"'), "saving pins the conversation task");
    assert.ok(pageSrc.includes("slot.task"), "the playground passes the chosen task");
  });

  it("filters the primary selector to conversation-eligible models", () => {
    assert.ok(pageSrc.includes("const conversationModels = allModels.filter((model) => model.tasks.conversation)"));
    assert.ok(pageSrc.includes("not for conversation"), "ineligible models are visibly labelled in the playground");
  });

  it("labels unsupported capabilities instead of faking them", () => {
    assert.ok(flatPage.includes("Fine-tuning / training jobs:"), "fine-tuning section exists");
    assert.ok(flatPage.includes("unsupported"), "it says unsupported");
    assert.ok(flatPage.includes("no job will ever be shown as started or complete here"), "no fake jobs");
    assert.ok(flatPage.includes("never displayed"), "key editing is refused, honestly");
  });

  it("states the test mode can never perform dangerous production actions", () => {
    assert.ok(
      flatPage.includes("can never publish a product, purchase inventory, send a payment or modify any record"),
      "the playground states it cannot perform dangerous production actions",
    );
    assert.ok(flatPage.includes("no tools are attached"), "the playground runs tool-free completions");
  });

  it("reads no secrets in the browser", () => {
    assert.ok(!pageSrc.includes("process.env"), "no environment access client-side");
    assert.ok(!pageSrc.includes("API_KEY"), "no API key names in the page");
    assert.ok(!pageSrc.includes("SUPABASE_SERVICE"), "no service-role reference");
  });

  it("stays responsive — wrapping layouts, no fixed pixel widths", () => {
    assert.ok(pageSrc.includes("flexWrap"), "cards wrap on narrow screens");
    assert.ok(pageSrc.includes("minWidth"), "min widths instead of fixed widths");
    assert.ok(!/width:\s*\d{3,}/.test(pageSrc), "no large fixed widths");
    const fontSizes = [...pageSrc.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)].map((match) => Number(match[1]));
    assert.ok(fontSizes.length > 10, "the page styles its text");
    assert.ok(Math.min(...fontSizes) >= 11, `no sub-11px text (min was ${Math.min(...fontSizes)})`);
  });
});

describe("playground test action stays read-only and informative", () => {
  it("accepts an optional message, answers with an excerpt, and reports the task", () => {
    assert.ok(modelsRouteSrc.includes("message: z.string().max(500).optional()"), "bounded message input");
    assert.ok(modelsRouteSrc.includes("replyText"), "the reply excerpt is returned");
    assert.ok(modelsRouteSrc.includes("parsed.data.message?.trim()"), "the message reaches the completion");
    assert.ok(
      modelsRouteSrc.includes("maxTokens: parsed.data.message?.trim() ? 400 : 16"),
      "a playground reply is capped",
    );
  });

  it("the test completion carries no tools and no write path", () => {
    const generateCall = modelsRouteSrc.slice(
      modelsRouteSrc.indexOf("const result = await generate("),
      modelsRouteSrc.indexOf(");", modelsRouteSrc.indexOf("const result = await generate(")),
    );
    assert.ok(generateCall.length > 0, "the test calls generate directly");
    assert.ok(!generateCall.includes("tools"), "no tools are attached to a test");
    assert.ok(!generateCall.includes("supabase"), "no database access in the test call");
  });
});
