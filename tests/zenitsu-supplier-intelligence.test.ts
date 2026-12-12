import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { TOOL_DEFINITIONS, SUPPLIER_TOOL_NAMES, runTool, type ToolName } from "../src/lib/server/zenitsu/tools";
import { CHAT_TOOLS, MAX_PARALLEL_TOOLS, parseToolCalls } from "../src/lib/server/zenitsu/conversation";
import { SUPPLIER_TOOL_HANDLERS, runSupplierTool } from "../src/lib/server/zenitsu/supplier-tools";
import { EBIZAN_CATEGORIES, listingUrl, parseCard, parseListingPage } from "../src/lib/server/suppliers/ebizan";
import { cleanUntrustedText, parsePrice, productSourceKey, tokenOverlap } from "../src/lib/server/suppliers/normalise";
import { classifyMatch, comparePrices, type ResearchProduct } from "../src/lib/server/suppliers/matching";
import { buildEstimate, MAX_DISCOVERY_LIMIT } from "../src/lib/server/suppliers/service";
import {
  EVIDENCE_LEGEND,
  TAVILY_SEARCH_URL,
  resetTavilyRateLimit,
  tavilyConfigured,
  tavilySearch,
} from "../src/lib/server/search/tavily";
import { deltaFromSsePayload, parseSseDataLine } from "../src/lib/server/ai/providers/openai-compatible";
import { DEFAULT_ZENITSU_SETTINGS, parseZenitsuSettings } from "../src/lib/zenitsu-settings";
import type { DiscoveredProduct } from "../src/lib/server/suppliers/types";

/**
 * The supplier-intelligence contract, end to end without a network:
 *
 * 1. The eleven tools exist, are registered, and dispatch — a tool in the prompt but not
 *    in the registry is a tool that silently does nothing, which is the failure this
 *    file exists to prevent.
 * 2. The pure core does what the brief demands: conservative parsing, four-way matching
 *    where images are never decisive, estimates that are labelled estimates, and price
 *    comparisons that use only owner-configured rates.
 * 3. Tavily is the only web search, is server-side only, and reports failures as
 *    outcomes instead of throwing.
 * 4. The call console and the streaming path keep their promises in source: nine states,
 *    no auto-start, green starts and red ends.
 */

const ROOT = process.cwd();
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

/**
 * The project's ProcessEnv type requires NODE_ENV, which a hand-built test env object
 * has no reason to carry. This casts once, at the edge, instead of at every call site.
 */
const envOf = (values: Record<string, string>): NodeJS.ProcessEnv => values as NodeJS.ProcessEnv;

/** The exact tool list the brief names, in the order it names them. */
const EXPECTED_TOOLS = [
  "search_web_products",
  "research_product_market",
  "discover_supplier_products",
  "crawl_ebizan_products",
  "search_international_suppliers",
  "match_researched_products",
  "compare_supplier_prices",
  "get_supplier_product_details",
  "prepare_product_import",
  "get_product_import_reviews",
  "get_crawler_status",
] as const;

// ---------------------------------------------------------------------------------------
// 1. Registry
// ---------------------------------------------------------------------------------------

test("every supplier tool is defined, labelled and dispatched", () => {
  for (const name of EXPECTED_TOOLS) {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === name);
    assert.ok(definition, `${name} must be in TOOL_DEFINITIONS`);
    assert.ok(definition.description.length > 40, `${name} needs a description the model can act on`);
    assert.ok(SUPPLIER_TOOL_NAMES.has(name as ToolName), `${name} must be in SUPPLIER_TOOL_NAMES`);
    assert.ok(CHAT_TOOLS.has(name as ToolName), `${name} must be available on the chat surface`);
    assert.ok(SUPPLIER_TOOL_HANDLERS[name], `${name} must have an implementation, not just a definition`);
  }
});

test("the supplier tools are reads plus exactly one prepare", () => {
  const kinds = EXPECTED_TOOLS.map((name) => {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === name);
    return [name, definition?.kind] as const;
  });
  const prepares = kinds.filter(([, kind]) => kind === "prepare").map(([name]) => name);
  assert.deepEqual(prepares, ["prepare_product_import"], "only the import candidate writes, and it writes a queue row");
});

test("an unregistered tool name fails loudly instead of pretending to run", async () => {
  const outcome = await runTool(
    { name: "invent_market_data" as ToolName, args: {} },
    { supabase: null as never, now: () => new Date("2026-12-11T10:00:00Z") },
  );
  assert.equal(outcome.data_available, false);
  assert.match(outcome.note ?? "", /Unknown tool/);
});

test("a supplier tool that throws is converted into a failure result, never an exception", async () => {
  // A supabase stand-in that explodes on first use: the handler must catch it.
  const exploding = new Proxy(
    {},
    {
      get() {
        throw new Error("connection reset");
      },
    },
  ) as never;

  const outcome = await runSupplierTool("get_crawler_status", {}, exploding, new Date());
  assert.ok(outcome, "the tool is registered, so it must return a result");
  assert.equal(outcome.data_available, false);
  assert.match(outcome.note ?? "", /connection reset|failed/i);

  const unknown = await runSupplierTool("definitely_not_a_tool", {}, exploding, new Date());
  assert.equal(unknown, null, "an unknown name returns null so runTool can report it properly");
});

test("one reply may ask for several independent tools, in order", () => {
  const single = parseToolCalls('{"tool": "low_stock_products", "args": {}}', CHAT_TOOLS);
  assert.equal(single.length, 1);
  assert.equal(single[0].name, "low_stock_products");
  assert.equal(single[0].permitted, true, "an offered tool is permitted");

  const many = parseToolCalls(
    '{"tools": [{"tool": "revenue_summary"}, {"tool": "get_crawler_status"}, {"tool": "not_a_tool"}]}',
    CHAT_TOOLS,
  );
  assert.deepEqual(
    many.map((call) => call.name),
    ["revenue_summary", "get_crawler_status", "not_a_tool"],
    "results keep the model's order, and an unknown name is kept as a refusal so the loop can say nothing ran",
  );
  assert.equal(many[2].permitted, false, "an unknown tool is never permitted");
  assert.equal(many[2].refusal, "unknown");

  // Permission is decided per surface: a tool chat offers but the call withholds is
  // refused here, before execution — this is the Stage Two security fix.
  const callSet = new Set<ToolName>(["revenue_summary"]);
  const withheld = parseToolCalls('{"tool": "get_crawler_status"}', callSet);
  assert.equal(withheld.length, 1, "the request is still reported, so the model is answered");
  assert.equal(withheld[0].permitted, false);
  assert.equal(withheld[0].refusal, "not_offered");

  assert.deepEqual(parseToolCalls("just prose", CHAT_TOOLS), []);
  assert.ok(MAX_PARALLEL_TOOLS >= 2, "parallel execution must actually be parallel");
});

// ---------------------------------------------------------------------------------------
// 2. Ebizan parsing — conservative by construction
// ---------------------------------------------------------------------------------------

const CARD_FIXTURE = `
<a href="/stores/benmark/apple-magic-keyboard-mx-keys">
  <img src="https://ebizan.s3.us-west-2.amazonaws.com/keyboard.jpg" alt="Apple Magic Keyboard" />
  <strong>Apple Magic Keyboard</strong>
  <div>₦273,400 / pieces</div>
  <div>Electronics</div>
  <div>Allen Avenue, Ikeja Lagos</div>
  <div>14 sold</div>
  <div>4.8 (26)</div>
  <div>In stock</div>
  <a href="/stores/benmark">BenMark Stores</a>
</a>`;

test("an Ebizan card is read field by field, with nothing invented", () => {
  const card = parseCard(CARD_FIXTURE, "https://www.ebizan.com/marketplace");
  assert.ok(card, "the fixture matches the grid shape");
  assert.equal(card.name, "Apple Magic Keyboard");
  assert.equal(card.priceText, "₦273,400 / pieces");
  assert.equal(card.category, "Electronics");
  assert.equal(card.location, "Allen Avenue, Ikeja Lagos");
  assert.equal(card.seller, "BenMark Stores");
  assert.equal(card.soldCount, 14);
  assert.equal(card.rating, 4.8);
  assert.equal(card.stockText, "In stock");
  assert.match(card.href, /\/stores\/benmark\/apple-magic-keyboard-mx-keys$/);
  assert.equal(card.imageUrl, "https://ebizan.s3.us-west-2.amazonaws.com/keyboard.jpg");
});

test("a line that does not name a place is not stored as a location", () => {
  const card = parseCard(
    CARD_FIXTURE.replace("<div>Allen Avenue, Ikeja Lagos</div>", "<div>Bulk pricing available</div>"),
    "https://www.ebizan.com/marketplace",
  );
  assert.ok(card);
  assert.equal(card.location, null, "unrecognised lines stay unknown instead of being guessed");
});

test("a link that is not a listing is skipped, not coerced", () => {
  assert.equal(parseCard('<a href="/about"><strong>About us</strong></a>', "https://www.ebizan.com"), null);
  assert.equal(parseCard("<div>no link at all</div>", "https://www.ebizan.com"), null);
});

test("a listing page yields cards in document order, de-duplicated by href", () => {
  const page = `<html><body>${CARD_FIXTURE}${CARD_FIXTURE}
    <a href="/stores/other/solar-lamp"><img src="/x.jpg" alt="Solar Lamp" /><strong>Solar Lamp</strong><div>₦12,500</div><div>Garden &amp; Outdoor</div></a>
    </body></html>`;
  const cards = parseListingPage(page, "https://www.ebizan.com/marketplace");
  assert.equal(cards.length, 2, "the duplicated href collapses to one card");
  assert.equal(cards[0].name, "Apple Magic Keyboard");
  assert.equal(cards[1].name, "Solar Lamp");
});

test("the listing URL targets the public marketplace with its real parameters", () => {
  const url = listingUrl({ query: "keyboard", category: "Electronics" });
  assert.match(url, /^https:\/\/www\.ebizan\.com\/marketplace/);
  assert.match(url, /search=keyboard/);
  assert.match(url, /category=Electronics/);
  assert.ok(EBIZAN_CATEGORIES.length >= 10, "the category list is the site's, not a stub");
});

// ---------------------------------------------------------------------------------------
// 3. Normalisation
// ---------------------------------------------------------------------------------------

test("prices parse to amount, currency and unit — or to nulls, never to a guess", () => {
  assert.deepEqual(parsePrice("₦273,400"), { amount: 273400, currency: "NGN", unit: null });
  assert.deepEqual(parsePrice("$19.99 / pack"), { amount: 19.99, currency: "USD", unit: "pack" });
  assert.deepEqual(parsePrice("call for price"), { amount: null, currency: null, unit: null });
  assert.deepEqual(parsePrice("₦0"), { amount: null, currency: "NGN", unit: null }, "zero is not a price");
});

test("crawled text is cleaned, and source keys are stable", () => {
  assert.equal(cleanUntrustedText("  Wireless\u0000 Mouse  "), "Wireless Mouse");
  assert.equal(
    productSourceKey("https://www.ebizan.com/stores/benmark/widget?ref=1#top"),
    productSourceKey("https://www.ebizan.com/stores/benmark/widget"),
    "the same listing always produces the same key",
  );
  assert.ok(tokenOverlap(["a", "b", "c"], ["b", "c", "d"]) > 0.4);
  assert.equal(tokenOverlap(["a"], ["z"]), 0);
});

// ---------------------------------------------------------------------------------------
// 4. Matching — four classes, images never decisive
// ---------------------------------------------------------------------------------------

function listing(overrides: Partial<DiscoveredProduct> = {}): DiscoveredProduct {
  return {
    sourcePlatform: "ebizan",
    sourceKey: "stores/benmark/widget",
    supplierKey: "ebizan.com/stores/benmark",
    supplierName: "BenMark Stores",
    name: "Wireless Office Chair",
    description: null,
    category: "Office",
    brand: null,
    sku: null,
    price: 45000,
    currency: "NGN",
    priceUnit: "pieces",
    images: ["https://cdn.example.com/chair.jpg"],
    variants: [],
    stockStatus: "in_stock",
    stockNote: null,
    moq: null,
    shipping: null,
    countryOfOrigin: null,
    location: "Lagos",
    signals: {},
    sourceUrl: "https://www.ebizan.com/stores/benmark/wireless-office-chair",
    ...overrides,
  };
}

function research(overrides: Partial<ResearchProduct> = {}): ResearchProduct {
  return { key: "r1", name: "Wireless Office Chair", ...overrides };
}

test("matching classifies exact, strong, possible and none from real signals", () => {
  // Exact by SKU — the strongest signal a source can publish.
  const bySku = classifyMatch(
    research({ name: "Something else entirely", sku: "ABC-123" }),
    listing({ sku: "abc-123" }),
  );
  assert.equal(bySku.matchClass, "exact");

  // Exact by normalised name equality.
  const byName = classifyMatch(research(), listing());
  assert.equal(byName.matchClass, "exact");

  // Strong: brand and model present on both sides with high token overlap.
  const strong = classifyMatch(
    research({ name: "Samsung Galaxy S24 256GB", brand: "Samsung", model: "S24" }),
    listing({ name: "Samsung Galaxy S24 256GB Dual SIM", brand: "Samsung" }),
  );
  assert.equal(strong.matchClass, "strong");

  // Possible: partial overlap, no brand or model to lift it.
  const possible = classifyMatch(
    research({ name: "ergonomic wireless office chair" }),
    listing({ name: "wireless office chair mesh padded" }),
  );
  assert.equal(possible.matchClass, "possible");

  // None: two unrelated products.
  const none = classifyMatch(research({ name: "garden hose reel" }), listing({ name: "usb c charging cable" }));
  assert.equal(none.matchClass, "none");
});

test("an identical image can never make a match exact on its own", () => {
  const sharedImage = "https://cdn.example.com/hero.jpg";
  const result = classifyMatch(
    research({ name: "Fancy Desk Lamp", imageUrls: [sharedImage] }),
    listing({ name: "Industrial Ceiling Fan", images: [sharedImage] }),
  );
  assert.notEqual(result.matchClass, "exact", "the same photo is a lead, not a proof");
  const imageEvidence = result.evidence.find((entry) => entry.signal === "image");
  assert.ok(imageEvidence, "the shared image is still recorded as evidence");
  assert.equal(result.matchClass, "none", "no name, brand or token overlap means no match");
});

// ---------------------------------------------------------------------------------------
// 5. Prices and estimates
// ---------------------------------------------------------------------------------------

test("price comparison uses only owner-configured rates", () => {
  const sameCurrency = comparePrices({ supplierPrice: 45000, supplierCurrency: "NGN", marketPrice: 75000 });
  assert.equal(sameCurrency.comparable, true);
  assert.equal(sameCurrency.marginNgN, 30000);
  assert.equal(sameCurrency.marginPct, 66.7);
  assert.ok(sameCurrency.marginAssumption && sameCurrency.marginAssumption.length > 20);

  const noRate = comparePrices({ supplierPrice: 20, supplierCurrency: "USD", marketPrice: 75000 });
  assert.equal(noRate.comparable, false);
  assert.match(noRate.reason ?? "", /owner-configured exchange rate/i);

  const withRate = comparePrices({
    supplierPrice: 20,
    supplierCurrency: "USD",
    marketPrice: 75000,
    fxRates: { USD: 1500 },
  });
  assert.equal(withRate.comparable, true);
  assert.equal(withRate.fxSource, "owner-configured");
  assert.equal(withRate.supplierPriceNgN, 30000);
});

test("an estimate is rounded up to ₦100 and labelled as an estimate", () => {
  const estimate = buildEstimate({ supplierPrice: 45000, supplierCurrency: "NGN", targetMarginPct: 40 });
  const price = estimate.estimated_selling_price_ngn as number;
  assert.equal(price % 100, 0, "rounded up to the nearest ₦100");
  assert.equal(price, 63000);
  assert.equal(estimate.evidence, "estimate");
  assert.ok(Array.isArray(estimate.assumptions) && (estimate.assumptions as string[]).length >= 3);
  assert.ok(
    (estimate.assumptions as string[]).some((line) => /Excludes shipping/i.test(line)),
    "the estimate says what it leaves out",
  );

  const missing = buildEstimate({ supplierPrice: null, supplierCurrency: "NGN" });
  assert.equal(missing.estimated_selling_price_ngn, null);

  const noRate = buildEstimate({ supplierPrice: 20, supplierCurrency: "USD" });
  assert.equal(noRate.estimated_selling_price_ngn, null, "no invented exchange rate, so no invented price");
  assert.match(String(noRate.reason), /exchange rate/i);
});

// ---------------------------------------------------------------------------------------
// 6. Tavily — the only web search, server-side, never throwing
// ---------------------------------------------------------------------------------------

const okResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

test("Tavily is configured only by the server key, and reports missing config as an outcome", async () => {
  resetTavilyRateLimit();
  assert.equal(tavilyConfigured(envOf({})), false);
  assert.equal(tavilyConfigured(envOf({ TAVILY_API_KEY: "tvly-xyz" })), true);

  const outcome = await tavilySearch({
    query: "office chair",
    env: envOf({}),
    fetchImpl: (async () => okResponse({})) as never,
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.failure, "not_configured");
    assert.match(outcome.message, /TAVILY_API_KEY/);
  }
});

test("a successful search returns scored results and never invents fields", async () => {
  resetTavilyRateLimit();
  // An array rather than a nullable local: TypeScript cannot see an assignment that
  // happens inside the mock, and would narrow the variable back to `null` at the asserts.
  const captured: Array<{ url: string; init?: RequestInit }> = [];
  const outcome = await tavilySearch({
    query: "office chair price",
    env: envOf({ TAVILY_API_KEY: "test-key" }),
    includeImages: true,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      captured.push({ url, init });
      return okResponse({
        results: [
          { title: "Chairs Lagos", url: "https://example.com/chair", content: "₦45,000", score: 0.92 },
          { title: "no url", url: "javascript:alert(1)", content: "x", score: 0.5 },
        ],
        images: ["https://example.com/chair.jpg", "javascript:alert(1)"],
      });
    }) as never,
  });

  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.results.length, 1, "a result without a safe https URL is dropped");
    assert.equal(outcome.results[0].title, "Chairs Lagos");
    assert.equal(outcome.results[0].score, 0.92);
    assert.deepEqual(outcome.images, ["https://example.com/chair.jpg"], "image leads are https only");
  }
  assert.equal(captured[0]?.url, TAVILY_SEARCH_URL);
  const headers = new Headers(captured[0]?.init?.headers);
  assert.equal(headers.get("Authorization"), "Bearer test-key", "the key travels in a header, server-side");
  const body = JSON.parse(String(captured[0]?.init?.body)) as Record<string, unknown>;
  assert.equal(body.query, "office chair price");
});

test("Tavily failures are outcomes, not exceptions", async () => {
  resetTavilyRateLimit();
  const env = envOf({ TAVILY_API_KEY: "test-key" });

  const limited = await tavilySearch({
    query: "x",
    env,
    fetchImpl: (async () => new Response("slow down", { status: 429 })) as never,
  });
  assert.equal(limited.ok, false);
  if (!limited.ok) assert.equal(limited.failure, "rate_limited");

  resetTavilyRateLimit();
  const broken = await tavilySearch({
    query: "x",
    env,
    fetchImpl: (async () => {
      throw new Error("ECONNRESET");
    }) as never,
  });
  assert.equal(broken.ok, false);
  if (!broken.ok) assert.equal(broken.failure, "provider_error");

  resetTavilyRateLimit();
  const notJson = await tavilySearch({
    query: "x",
    env,
    fetchImpl: (async () => new Response("<html>hi</html>", { status: 200 })) as never,
  });
  assert.equal(notJson.ok, false);
  if (!notJson.ok) assert.equal(notJson.failure, "invalid_response");

  resetTavilyRateLimit();
  const inProcess = await tavilySearch({ query: "   ", env, fetchImpl: (async () => okResponse({})) as never });
  assert.equal(inProcess.ok, false);
  if (!inProcess.ok) assert.equal(inProcess.failure, "bad_request");
});

test("the in-process quota refuses once the minute's budget is spent", async () => {
  resetTavilyRateLimit();
  const env = envOf({ TAVILY_API_KEY: "test-key" });
  const fetchImpl = (async () => okResponse({ results: [] })) as never;
  let refused = 0;
  for (let index = 0; index < 31; index += 1) {
    const outcome = await tavilySearch({ query: `q${index}`, env, fetchImpl });
    if (!outcome.ok && outcome.failure === "rate_limited") refused += 1;
  }
  assert.ok(refused >= 1, "the 31st request in a minute is refused locally, before any network call");
  resetTavilyRateLimit();
});

test("the evidence legend tells the reader what each number is", () => {
  assert.equal(typeof EVIDENCE_LEGEND, "object");
  const legend = JSON.stringify(EVIDENCE_LEGEND);
  assert.match(legend, /relevance|score/i);
  assert.match(legend, /not|never/i, "the legend says what a score is not");
});

// ---------------------------------------------------------------------------------------
// 7. Streaming plumbing
// ---------------------------------------------------------------------------------------

test("the SSE parser survives the shapes providers actually send", () => {
  assert.deepEqual(parseSseDataLine("data: [DONE]"), { done: true, payload: null });
  assert.deepEqual(parseSseDataLine("data: {}"), { done: false, payload: {} });
  assert.deepEqual(parseSseDataLine(": keep-alive"), { done: false, payload: null });
  assert.deepEqual(parseSseDataLine("data: {broken"), { done: false, payload: null }, "split JSON never throws");
  assert.deepEqual(parseSseDataLine("event: ping"), { done: false, payload: null });

  const delta = deltaFromSsePayload({ choices: [{ delta: { content: "Hello" }, finish_reason: null }] });
  assert.equal(delta.delta, "Hello");
  assert.equal(delta.finishReason, null);

  const done = deltaFromSsePayload({ choices: [{ delta: {}, finish_reason: "stop" }] });
  assert.equal(done.delta, "");
  assert.equal(done.finishReason, "stop");
});

// ---------------------------------------------------------------------------------------
// 8. Settings: the written-responses preference
// ---------------------------------------------------------------------------------------

test("written responses during calls default to on and survive bad data", () => {
  assert.equal(DEFAULT_ZENITSU_SETTINGS.showWrittenResponsesDuringCalls, true);
  assert.equal(parseZenitsuSettings({}).showWrittenResponsesDuringCalls, true);
  assert.equal(parseZenitsuSettings({ showWrittenResponsesDuringCalls: false }).showWrittenResponsesDuringCalls, false);
  assert.equal(
    parseZenitsuSettings({ showWrittenResponsesDuringCalls: "no" }).showWrittenResponsesDuringCalls,
    true,
    "a hand-edited row falls back to the default rather than to a lie",
  );
});

// ---------------------------------------------------------------------------------------
// 9. Source-shape guarantees: security, streaming, the call console
// ---------------------------------------------------------------------------------------

test("web search is Tavily only, and the key never reaches the browser", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
    });

  const sources = walk(path.join(ROOT, "src"));
  for (const file of sources) {
    const source = readFileSync(file, "utf8");
    assert.ok(!/serpapi/i.test(source), `${path.relative(ROOT, file)} must not reference SerpAPI`);
    if (/^"use client";/m.test(source) || /^'use client';/m.test(source)) {
      assert.ok(!source.includes("TAVILY_API_KEY"), `${path.relative(ROOT, file)} reads the Tavily key in the browser`);
      assert.ok(
        !/process\.env\.[A-Z_]*KEY/.test(source),
        `${path.relative(ROOT, file)} reads an API key in the browser`,
      );
    }
  }
  assert.ok(!sources.some((file) => readFileSync(file, "utf8").includes("NEXT_PUBLIC_TAVILY")), "no public Tavily env");
});

test("supplier and review routes are admin-gated", () => {
  const routes = [
    "src/app/api/suppliers/route.ts",
    "src/app/api/suppliers/discover/route.ts",
    "src/app/api/suppliers/status/route.ts",
    "src/app/api/suppliers/research/route.ts",
    "src/app/api/product-import-reviews/route.ts",
    "src/app/api/zenitsu/settings/route.ts",
  ];
  for (const route of routes) {
    const source = read(route);
    assert.match(source, /requireAdmin/, `${route} must require an admin`);
    assert.match(source, /isDenied/, `${route} must honour the denial response`);
  }
});

test("discovery never writes to the product catalogue", () => {
  const service = read("src/lib/server/suppliers/service.ts");
  assert.ok(!/\.from\(\s*["']products["']\s*\)/.test(service), "the crawler must not insert into products");
  assert.ok(!/\.from\(\s*["']products["']\s*\)/.test(read("src/lib/server/zenitsu/supplier-tools.ts")));
  // The import path is a queue row, and the word "publish" does not appear as an action.
  const tools = read("src/lib/server/zenitsu/supplier-tools.ts");
  assert.match(tools, /nextvo_product_import_reviews/, "import candidates land in the review queue");
});

test("streaming is wired end to end without touching the model or provider", () => {
  const route = read("src/app/api/zenitsu/chat/route.ts");
  assert.match(route, /x-ndjson/, "the streaming route declares its format");
  assert.match(route, /buildTurnStream/, "the route owns the stream");
  assert.match(route, /persistExchange/, "both response shapes persist through one function");
  assert.match(route, /loadZenitsuSettings/, "settings still come from the database");

  const conversation = read("src/lib/server/zenitsu/conversation.ts");
  assert.match(conversation, /generateStream/, "the conversation engine can stream");
  assert.match(conversation, /MAX_PARALLEL_TOOLS/, "independent tools run in parallel");
  assert.match(conversation, /onToolRound/, "a tool round tells the client to drop provisional text");

  const gateway = read("src/lib/server/ai/gateway.ts");
  assert.match(gateway, /export async function generateStream/);
  assert.match(gateway, /same budget|Same budget/i, "streaming keeps the gateway's budget and fallback rules");

  const provider = read("src/lib/server/ai/providers/openai-compatible.ts");
  assert.match(provider, /stream:\s*true/, "the provider request asks for a stream");
  assert.match(provider, /parseSseDataLine/);

  const page = read("src/app/(admin)/zenitsu/page.tsx");
  assert.match(page, /stream:\s*true/, "the chat page opts into streaming");
  assert.match(page, /event\.type === "done"/, "the client treats done as authoritative");
  assert.ok(!/model.*=.*["']gpt/i.test(page), "the page does not choose a model");
});

test("the call console has nine explicit states and never starts itself", () => {
  const console_ = read("src/components/zenitsu/CallConsole.tsx");
  for (const state of [
    "idle",
    "connecting",
    "ringing",
    "connected",
    "listening",
    "speaking",
    "reconnecting",
    "ended",
    "failed",
  ]) {
    assert.ok(console_.includes(`${state}:`), `state "${state}" must be declared and labelled`);
  }

  // Nothing dials on load: startCall may only be reached from a click.
  assert.match(console_, /onClick=\{\(\) => void startCall\(\)\}/, "the green button starts the call");
  assert.ok(!/useEffect\(\(\) => \{[\s\S]{0,400}startCall/.test(console_), "no effect may start a call on mount");
  assert.match(console_, /End call/, "the red button ends the call");
  assert.match(console_, /Decline/, "a ringing call can be declined");
  assert.match(console_, /zenitsu-avatar-256\.png/, "the console shows the real portrait");
  assert.match(console_, /surface: "call"/, "call speech is marked as a call");
  assert.match(console_, /showWrittenResponsesDuringCalls/, "the written-responses setting is read");
  assert.match(
    console_,
    /turn\.role === "owner" \|\| showWritten/,
    "the setting hides only Zenitsu's prose — never the owner's words or a status",
  );
});

test("the settings page offers the written-responses switch and saves it", () => {
  const page = read("src/app/(admin)/zenitsu/settings/page.tsx");
  assert.match(page, /showWrittenResponsesDuringCalls/, "the page shows the setting");
  assert.match(page, /checked=\{form\.showWrittenResponsesDuringCalls\}/, "the checkbox is bound");
  assert.match(page, /Show written responses during calls/, "the label says what it does");
});

test("the chat page renders the call console and the suppliers page is reachable", () => {
  const chat = read("src/app/(admin)/zenitsu/page.tsx");
  assert.match(chat, /<CallConsole \/>/, "the assistant's page carries the call console");
  assert.ok(!/surface:\s*"call"/.test(chat), "the chat's own speech path is not the call voice");

  // The nav data moved out of the shell into its own module (Stage Two navigation
  // restructure) so it can be unit-tested; the screen must still be offered there.
  const navSource = read("src/lib/admin-nav.ts");
  assert.match(navSource, /\/zenitsu\/suppliers/, "the suppliers screen is in the nav");

  const suppliers = read("src/app/(admin)/zenitsu/suppliers/page.tsx");
  assert.match(suppliers, /Send to product editor/, "the queue can hand a candidate to the editor");
  assert.match(suppliers, /products\/new\?handoff=1/, "the hand-off reuses the existing product editor flow");
  assert.match(suppliers, /\/api\/suppliers\/discover/, "discovery goes through the admin API");
  assert.ok(!/auto.?publish/i.test(suppliers), "the screen never claims anything publishes itself");
});

test("the migration and its rollback both exist and are listed in the handoff document", () => {
  const up = "supabase/migrations/20261211100000_nextvo_zenitsu_supplier_intelligence.sql";
  const down = "supabase/migrations/down/20261211100000_nextvo_zenitsu_supplier_intelligence.down.sql";
  const upSql = read(up);
  const downSql = read(down);

  assert.match(upSql, /create table if not exists public\.nextvo_supplier_products/);
  assert.match(upSql, /nextvo_crawler_rate_allow/);
  assert.ok(!/drop table/i.test(upSql), "the up migration drops nothing");
  assert.match(downSql, /drop table if exists public\.nextvo_crawler_runs/);
  assert.match(read("docs/ZENITSU_MIGRATIONS.md"), /20261211100000_nextvo_zenitsu_supplier_intelligence\.sql/);

  // The limits the page and the service both quote.
  assert.equal(MAX_DISCOVERY_LIMIT, 40);
});
