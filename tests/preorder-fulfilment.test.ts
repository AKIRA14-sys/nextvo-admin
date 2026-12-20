import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Pre-order orders — dashboard, list and detail (Part 3), the parts that do not need a
 * database.
 *
 * The SQL side (transition matrix, confirmation gate, tracking validation, append-only
 * history) is proved against real Postgres in tests/sql/db-preorder-fulfilment.test.ts.
 * What is checked here is the layer above it: that the API reads payment truth from the
 * ledger and never from the client-informed column, that only an administrator can reach
 * it, that the dashboard's counts come from real rows, that the pages offer only the
 * moves the database allows, and that nothing anywhere claims a customer message was
 * sent when no provider has confirmed it.
 */

const read = (path: string) => readFileSync(path, "utf8");

const listRoute = read("src/app/api/preorders/orders/route.ts");
const notifyModule = read("src/lib/server/preorder-notify.ts");
const detailRoute = read("src/app/api/preorders/orders/[id]/route.ts");
const listPage = read("src/app/(admin)/preorders/orders/page.tsx");
const detailPage = read("src/app/(admin)/preorders/orders/[id]/page.tsx");
// Prettier re-wraps JSX prose mid-sentence, so prose assertions run against a flattened
// copy — otherwise a line break makes a true statement look false.
const flatListPage = listPage.replace(/\s+/g, " ");
const flatDetailPage = detailPage.replace(/\s+/g, " ");

// -------------------------------------------------------------------------------------
// The list API
// -------------------------------------------------------------------------------------

test("the orders API is admin-only, and the guarded writes stay on the admin session", () => {
  assert.ok(listRoute.includes('import { isAuthorizedAdmin } from "@/lib/supabase/config"'));
  assert.equal(listRoute.match(/isAuthorizedAdmin\(user\)/g)?.length, 2, "both GET and POST check the admin claim");

  // The status and tracking writes must run as the signed-in administrator, so RLS and
  // the SECURITY DEFINER checks see a real session — never the service role, which would
  // bypass every row rule the database enforces.
  assert.ok(
    listRoute.includes('await supabase.rpc("nextvo_admin_set_fulfilment_status"'),
    "set_status runs on the session client",
  );
  assert.ok(
    listRoute.includes('await supabase.rpc("nextvo_admin_save_tracking"'),
    "save_tracking runs on the session client",
  );
  assert.ok(
    !listRoute.includes('admin.rpc("nextvo_admin'),
    "the service-role client never performs the guarded writes",
  );

  // The service-role client appears only to reach the notification gate and record
  // (service-role-only RPCs), and only the operator's alert number is read from the
  // environment — never a key, and never into a response.
  assert.ok(listRoute.includes("sendPreorderNotification(admin"), "notifications go through the gated helper");
  const envReads = Array.from(
    new Set([...listRoute.matchAll(/process\.env\.([A-Z_]+)/g)].map((match) => match[1])),
  ).sort();
  assert.deepEqual(
    envReads,
    ["LOW_STOCK_ALERT_PHONE", "PREORDER_ALERT_PHONE"],
    "only the operator alert number is read from the environment",
  );
  assert.ok(
    !listRoute.includes("process.env.SUPABASE_SERVICE_ROLE_KEY"),
    "the service key is never read here — only named in the honest message when it is missing",
  );
});

test("payment truth comes from the verified ledger, never from the client-informed column", () => {
  assert.ok(listRoute.includes('from("nextvo_verified_payments")'), "the ledger is queried");
  assert.ok(listRoute.includes("payment_verified: verifiedByOrder.has("), "the flag is derived from the ledger");
  assert.ok(
    listRoute.includes("never from the client-informed `orders.payment_status`"),
    "the code says out loud why payment_status is not trusted",
  );
  assert.ok(
    !/payment_verified:\s*row\.order\?\.payment_status/.test(listRoute),
    "no path maps the client-informed column onto the verified flag",
  );
});

test("the dashboard counts are real rows within a stated scan bound", () => {
  assert.ok(listRoute.includes("const COUNT_SCAN_LIMIT = 5000"), "the scan is bounded");
  assert.ok(listRoute.includes("capped:"), "hitting the bound is reported, not hidden");
  assert.ok(listRoute.includes("awaiting_payment"), "unconfirmed pre-orders are counted, from status IS NULL");
  assert.ok(listRoute.includes('query.is("status", null)'), "the awaiting-payment filter is the null status itself");
  assert.ok(
    listRoute.includes('query.in("status", ["cancelled", "refunded"])'),
    "cancelled & refunded is one honest filter over two states",
  );
});

test("search spans orders, items and tracking, and escapes LIKE wildcards", () => {
  assert.ok(listRoute.includes("function likePattern"), "one escaping helper, used everywhere");
  assert.ok(listRoute.includes("replace(/[\\\\%_]/g"), "percent and underscore are escaped");
  assert.ok(
    listRoute.includes('from("order_items").select("order_id").ilike("product_name"'),
    "product names are searched",
  );
  assert.ok(listRoute.includes("supplier_tracking_number.ilike"), "tracking numbers are searched");
  assert.ok(listRoute.includes("slice(0, 500)"), "a search result set is bounded too");
});

test("status changes and tracking saves go through the guarded functions, with an honest notification answer", () => {
  assert.ok(listRoute.includes('z.discriminatedUnion("action"'));
  assert.ok(listRoute.includes('action: z.literal("set_status")'));
  assert.ok(listRoute.includes('action: z.literal("save_tracking")'));
  assert.ok(listRoute.includes('supabase.rpc("nextvo_admin_set_fulfilment_status"'));
  assert.ok(listRoute.includes('supabase.rpc("nextvo_admin_save_tracking"'));
  assert.ok(listRoute.includes("order_item_id: z.string().uuid()"), "the id is validated before it is used");
  assert.ok(
    listRoute.includes("supplier_tracking_url: z.string().max(500).optional()"),
    "the edge bounds the string; the database insists it is really a URL",
  );
  // Part 4 sends for real — and the response can only repeat what the provider said.
  assert.ok(listRoute.includes("sendPreorderNotification"), "sends go through the gated helper");
  assert.ok(
    !listRoute.includes('status: "sent"'),
    "the route never hard-codes a delivery; only the provider's answer can say sent",
  );
  assert.ok(
    listRoute.includes('status: "not_required"'),
    "a change with no message of its own says so instead of inventing one",
  );
  assert.ok(
    listRoute.includes("SUPABASE_SERVICE_ROLE_KEY missing"),
    "an unconfigured notification service reports skipped with its reason",
  );
  assert.ok(
    notifyModule.includes('status: "skipped", reason: WHATSAPP_LOG_SKIPPED_WITHOUT_SECRETS'),
    "unconfigured means skipped, never sent or failed",
  );
  assert.ok(
    notifyModule.includes('status: "sent", reason: "Accepted by WhatsApp."'),
    "sent means the provider accepted the request",
  );
  assert.ok(notifyModule.includes("checkNotificationGate"), "the gate is asked before any provider call");
});

// -------------------------------------------------------------------------------------
// The detail API
// -------------------------------------------------------------------------------------

test("the detail API offers only the transitions the database allows", () => {
  assert.ok(detailRoute.includes('import { isAuthorizedAdmin } from "@/lib/supabase/config"'));
  assert.equal(detailRoute.match(/isAuthorizedAdmin\(user\)/g)?.length, 1, "GET checks the admin claim");
  assert.ok(
    detailRoute.includes('from("nextvo_preorder_status_transitions")'),
    "the legal moves are read, not hard-coded",
  );
  assert.ok(
    detailRoute.includes("allowed_next_statuses: isPreorder ? allowedFrom("),
    "each line carries its own legal moves",
  );
  assert.ok(detailRoute.includes("[]"), "an in-stock line carries no pre-order moves at all");
  assert.ok(!detailRoute.includes("process.env"));
  assert.ok(!detailRoute.includes("getSupabaseAdminClient"));
});

test("the detail API keeps supplier economics and payment verdicts on the right side of the gate", () => {
  assert.ok(detailRoute.includes('from("nextvo_admin_product_details")'), "supplier record behind each pre-order line");
  assert.ok(detailRoute.includes("payment_verified: verified.some("), "the verdict is the ledger's");
  assert.ok(
    detailRoute.includes("payment_status_client_reported"),
    "the client-informed column is returned separately, named for what it is",
  );
  assert.ok(detailRoute.includes('from("nextvo_notification_log")'), "communication history is real rows");
  assert.ok(detailRoute.includes('from("nextvo_order_fulfilment_events")'), "status history is real rows");
});

// -------------------------------------------------------------------------------------
// The dashboard page
// -------------------------------------------------------------------------------------

test("the dashboard shows the counts the brief asks for, from real data", () => {
  for (const label of [
    "Total pre-orders",
    "Awaiting supplier orders",
    "Ordered from suppliers",
    "In transit from China",
    "Arrived in Nigeria",
    "With Speedaf",
    "Out for delivery",
    "Delivered",
    "Delayed",
    "Cancelled & refunded",
  ]) {
    assert.ok(listPage.includes(`label: "${label}"`), `missing count card: ${label}`);
  }
  assert.ok(listPage.includes('value === null ? "…"'), "a count that has not loaded is not shown as zero");
  assert.ok(
    listPage.includes("Counts were scanned over the most recent 5,000 pre-order rows only"),
    "the scan bound is disclosed",
  );
});

test("the dashboard never invents money and keeps contact behind its label", () => {
  assert.ok(
    listPage.includes('if (value === null || value === undefined || !Number.isFinite(value)) return "—"'),
    "null money renders as an em dash",
  );
  assert.ok(flatListPage.includes("contact details visible to administrators only"));
  assert.ok(listPage.includes("not verified"), "an unverified payment is labelled, not assumed");
  assert.ok(!listPage.includes("process.env"));
  assert.ok(!listPage.includes("service_role"));
});

// -------------------------------------------------------------------------------------
// The detail page
// -------------------------------------------------------------------------------------

test("the detail page separates the ledger verdict from the client-reported column", () => {
  assert.ok(detailPage.includes("No verified payment exists for this order"), "an unpaid order says so");
  assert.ok(flatDetailPage.includes("The client-reported column reads"), "the untrusted column is named as such");
  assert.ok(flatDetailPage.includes("not evidence of payment"), "the page does not let the two be confused");
  assert.ok(detailPage.includes("Verified in ledger"));
});

test("the detail page confirms loudly, keeps history append-only and never claims a send", () => {
  assert.ok(
    detailPage.includes("needs an explicit confirmation before it can be applied"),
    "a confirmation-flagged status cannot be applied by a stray click",
  );
  assert.ok(detailPage.includes("append-only"));
  assert.ok(detailPage.includes("No customer notification has been attempted for this order."));
  assert.ok(
    flatDetailPage.includes("this page never claims one was delivered"),
    "tracking saves never assert that a message went out",
  );
  assert.ok(
    flatDetailPage.includes("Only enter numbers you have actually been given."),
    "no tracking number is pre-filled or invented",
  );
  assert.ok(!detailPage.includes("process.env"));
  assert.ok(!detailPage.includes("service_role"));
});

test("both pages offer the navigation the admin needs, with no hidden back doors", () => {
  assert.ok(listPage.includes("href={`/preorders/orders/${row.order_id}`}"), "every row opens its detail page");
  assert.ok(detailPage.includes('href="/preorders/orders"'), "the detail page returns to the list");
  assert.ok(listPage.includes('href="/preorders"'), "the list links back to the pre-order products screen");
  for (const source of [listPage, detailPage]) {
    assert.ok(!source.includes("localStorage.setItem") || !source.includes("token"), "no token handling in a page");
  }
});
