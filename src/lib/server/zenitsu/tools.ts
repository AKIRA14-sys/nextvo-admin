import type { SupabaseClient } from "@supabase/supabase-js";
import { lagosDayRange } from "@/lib/lagos-time";
import { endsBeforeShopStart, isForwardLooking, parseRange, shopStartLabel, startsBeforeShopStart } from "./dates";
import { runSupplierTool } from "./supplier-tools";
import {
  preorderFulfilmentOverview,
  preorderProductsAtThreshold,
  preorderProductPerformance,
  preorderTrackingLookup,
} from "./preorder-tools";
import { currentLagosClock } from "./clock";

/**
 * Zenitsu's tool layer.
 *
 * Every tool is one of two shapes:
 *
 * - **Read** — a bounded query returning real records, always including the period it
 *   covers and the moment the data was read.
 * - **Prepare** — writes an approval request. Never performs the underlying action.
 *
 * There is no third shape. Nothing here spends money, sends anything, or changes a price.
 *
 * Each financial tool separates *verified* revenue from *pending* and *failed* figures,
 * because the single most damaging thing an assistant can do in this business is tell the
 * owner they earned money they have not received. `nextvo_verified_payments` is the only
 * source treated as paid.
 */

export type ToolResult = {
  tool: string;
  /** False when the underlying data could not be read. The model must then say so. */
  data_available: boolean;
  /** Human-readable explanation when data is unavailable. */
  note?: string;
  /** ISO timestamp of when this was read, so the model can state its freshness. */
  read_at: string;
  /** True when the surface refused the tool before execution: nothing ran. */
  refused?: boolean;
  /** The reporting window, present on every time-bounded tool. */
  period?: { start: string; end: string; timezone: string };
  data?: unknown;
};

const TZ = "Africa/Lagos";

export { lagosDayRange, lagosDayStart } from "@/lib/lagos-time";

function period(start: Date, end: Date, now?: Date, truncated = false) {
  const partial = now ? end.getTime() > now.getTime() : false;
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    timezone: TZ,
    // True when the requested range reached back before the shop existed. The figures
    // cover only the part that is real, and the model is told so it cannot imply that the
    // earlier stretch was a period of no trading.
    ...(truncated
      ? {
          starts_before_shop: true,
          note: `The shop's database starts on ${shopStartLabel()}. Figures cover only the part of this period from then.`,
        }
      : {}),
    // True when the window has not finished yet. A partial day's revenue is a running
    // total, and saying "revenue today" without that word overstates the day.
    partial,
  };
}

function failure(tool: string, note: string, now: Date): ToolResult {
  return { tool, data_available: false, note, read_at: now.toISOString() };
}

/**
 * The tool catalogue, as data.
 *
 * The model is given this list minus anything it is not permitted to call, so a
 * forbidden capability is absent from the prompt rather than present and refused.
 */
export type ToolName =
  | "revenue_summary"
  | "order_status_breakdown"
  | "customer_registrations"
  | "low_stock_products"
  | "top_products"
  | "orders_needing_attention"
  | "catalog_summary"
  | "list_catalog_products"
  | "get_current_datetime"
  | "request_approval"
  | "get_approval_requests"
  | "end_current_call"
  // Supplier intelligence and web research. Every one of these is implemented in
  // `supplier-tools.ts` with real database and network integration; none of them is a
  // prompt-only capability.
  | "search_web_products"
  | "research_product_market"
  | "discover_supplier_products"
  | "crawl_ebizan_products"
  | "search_international_suppliers"
  | "match_researched_products"
  | "compare_supplier_prices"
  | "get_supplier_product_details"
  | "prepare_product_import"
  | "get_product_import_reviews"
  | "get_crawler_status"
  // Pre-order fulfilment reads. Implemented in preorder-tools.ts against the snapshot
  // table, the counts view and the economics view — read-only, like the rest.
  | "preorder_fulfilment_overview"
  | "preorder_products_at_threshold"
  | "preorder_product_performance"
  | "preorder_tracking_lookup";

/** Tools that reach outside the shop's own tables (web search and supplier crawling). */
export const SUPPLIER_TOOL_NAMES: ReadonlySet<ToolName> = new Set<ToolName>([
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
]);

export type ToolDefinition = {
  name: ToolName;
  description: string;
  /** JSON-ish argument description shown to the model. */
  args: string;
  /** Reads only. A tool that prepares an approval is `prepare`. */
  kind: "read" | "prepare";
};

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "revenue_summary",
    kind: "read",
    description:
      "Verified paid revenue, order counts by status, and pending vs failed payment counts for a period. Verified revenue excludes pending and failed payments.",
    args: '{"start":"ISO date","end":"ISO date"} — omit both for today',
  },
  {
    name: "order_status_breakdown",
    kind: "read",
    description: "How many orders sit at each fulfilment status in a period, plus how many are unpaid.",
    args: '{"start":"ISO date","end":"ISO date"} — omit both for today',
  },
  {
    name: "customer_registrations",
    kind: "read",
    description: "Number of customers who registered in a period, and the most recent few.",
    args: '{"start":"ISO date","end":"ISO date"} — omit both for today',
  },
  {
    name: "low_stock_products",
    kind: "read",
    description: "Active products at or below a stock threshold, lowest first.",
    args: '{"threshold": number} — defaults to 5',
  },
  {
    name: "top_products",
    kind: "read",
    description: "Best-selling products by units in a period, from real order items.",
    args: '{"start":"ISO date","end":"ISO date","limit": number} — omit dates for last 30 days',
  },
  {
    name: "catalog_summary",
    kind: "read",
    description:
      "How many products the catalogue holds, and how many are active vs inactive. This is the catalogue, not sales: a product existing or being priced is not revenue.",
    args: "{} — no arguments",
  },
  {
    name: "orders_needing_attention",
    kind: "read",
    description:
      "Orders that are paid or partly paid but still unfulfilled, and orders with a balance due. Never claims an order is paid based on orders.payment_status alone.",
    args: '{"limit": number} — defaults to 10',
  },
  {
    name: "request_approval",
    kind: "prepare",
    description:
      "Raise a request for the owner to approve something you are not permitted to do yourself (purchases, refunds, emails, price changes, publishing). Use this instead of attempting the action.",
    args: '{"action": string, "summary": string, "reason": string, "estimated_cost_ngn": number|null}',
  },
  {
    name: "get_approval_requests",
    kind: "read",
    description:
      "Read approval requests and their status: pending, approved, rejected, plus the owner's decision note and timestamp. A decision belongs to the owner in the approval centre — this tool only reads it. Supplier purchases, refunds, commitments, publishing and price changes always need approval; never act on them without one.",
    args: '{"status": "pending"|"approved"|"rejected"|"expired", "limit": number} — omit both for pending',
  },
  {
    name: "list_catalog_products",
    description:
      "List real products from the NEXTVO storefront catalogue (public.products) with exact totals and pagination: name, price, stock, active status, created date, description/image when present. Use for any question about specific product names, prices, stock or 'which products'. Supplier discoveries and import-review items are NOT products and never appear here.",
    args: '{ status?: "active" | "inactive" | "all", search?: string (matches product name), page?: number (1-based), page_size?: number (1-50, default 12) }',
    kind: "read",
  },
  {
    name: "get_current_datetime",
    description:
      "Read the authoritative current date and time from the server clock in Africa/Lagos: date, time, weekday, timezone, UTC and local ISO. Use this for every 'what time / what date / what day / morning or evening / tomorrow / yesterday / days until' question — never compute time from memory.",
    args: "{}",
    kind: "read",
  },
  {
    name: "end_current_call",
    kind: "prepare",
    description:
      "End the voice call you are currently on, when the owner asks you to hang up or says goodbye. Ends the active session of this authenticated call only. Say the call has ended and nothing more will be spoken.",
    args: "{} — no arguments; the active session is taken from the server, never from the model",
  },
  // -----------------------------------------------------------------------------------
  // Supplier intelligence and web research
  //
  // Web search and supplier crawling are different services. `search_web_products` and
  // `research_product_market` read the wider web through Tavily; the discovery tools read
  // only the configured supplier sources. Use both when the owner asks for research and
  // then "search our suppliers for these".
  // -----------------------------------------------------------------------------------
  {
    name: "search_web_products",
    kind: "read",
    description:
      "Search the wider web for products matching a query. Returns titles, snippets, source URLs, relevance scores and image leads, plus a stored research_id. Relevance is not popularity and never a sales figure.",
    args: '{"query": string, "category": string|null, "limit": number}',
  },
  {
    name: "research_product_market",
    kind: "read",
    description:
      "Multi-angle market research for a product or category: observed prices, demand and trend indicators, and use cases, across several web searches. Stores one research row and labels each evidence type.",
    args: '{"query": string, "category": string|null}',
  },
  {
    name: "discover_supplier_products",
    kind: "read",
    description:
      "Search the configured supplier sources for listings matching a query or category, and store what is found. Say which source you used.",
    args: '{"query": string|null, "category": string|null, "source": "ebizan"|"international", "limit": number}',
  },
  {
    name: "crawl_ebizan_products",
    kind: "read",
    description:
      "Search the Ebizan marketplace (Nigerian B2B source) for listings. Public pages only: robots.txt, pacing and hourly limits are enforced and refusals are reported honestly.",
    args: '{"query": string|null, "category": string|null, "limit": number}',
  },
  {
    name: "search_international_suppliers",
    kind: "read",
    description:
      "Search the configured international wholesale source. Requires an authorised API or recorded written permission; if it is not configured, the result says exactly what is missing.",
    args: '{"query": string|null, "category": string|null, "limit": number}',
  },
  {
    name: "match_researched_products",
    kind: "read",
    description:
      "Match researched products against stored supplier listings using name, brand, model, SKU, specs and variants. Classifies exact / strong / possible / none with evidence. Images alone never make an exact match.",
    args: '{"research_id": string|null, "limit_per_product": number}',
  },
  {
    name: "compare_supplier_prices",
    kind: "read",
    description:
      "Compare a supplier listing's price with market prices observed in stored research, converting currencies only when the owner has configured a rate.",
    args: '{"supplier_product_id": string}',
  },
  {
    name: "get_supplier_product_details",
    kind: "read",
    description:
      "Read one stored supplier listing with its supplier record: price, stock, MOQ, shipping, images, source URL and when it was discovered.",
    args: '{"supplier_product_id": string|null, "source_url": string|null}',
  },
  {
    name: "prepare_product_import",
    kind: "prepare",
    description:
      "Queue a supplier listing as a product import review candidate for the owner: full product and supplier data, research references and an estimated NGN price with its assumptions. Nothing is published or ordered.",
    args: '{"supplier_product_id": string, "research_id": string|null, "target_margin_pct": number|null}',
  },
  {
    name: "get_product_import_reviews",
    kind: "read",
    description:
      "List queued product import review candidates and their status, so you can tell the owner what is waiting for approval.",
    args: '{"status": "pending"|"handed_off"|"rejected", "limit": number}',
  },
  {
    name: "get_crawler_status",
    kind: "read",
    description:
      "Recent crawler runs with counts and errors, supplier source configuration and readiness, and whether Tavily web search is configured.",
    args: "{} — no arguments",
  },
  {
    name: "preorder_fulfilment_overview",
    kind: "read",
    description:
      "Pre-order fulfilment state: line counts for every status (awaiting payment, confirmed, waiting to order, in transit, arrived, with Speedaf, delivered, delayed, cancelled/refunded) plus the first 10 lines awaiting supplier order, in transit from China, delayed, and in Nigeria. Counts come from the fulfilment snapshot table.",
    args: "{} — no arguments",
  },
  {
    name: "preorder_products_at_threshold",
    kind: "read",
    description:
      "Which pre-order products have reached or are approaching the configured paid-order threshold, with the threshold value. Conversion to in-stock requires an admin confirming physical arrival — never automatic.",
    args: "{} — no arguments",
  },
  {
    name: "preorder_product_performance",
    kind: "read",
    description:
      "Top pre-order products by confirmed paid units, with selling price, total supplier cost and ESTIMATED gross profit (selling − total supplier cost; excludes all other expenses).",
    args: "{} — no arguments",
  },
  {
    name: "preorder_tracking_lookup",
    kind: "read",
    description:
      "One order's pre-order lines by tracking code: fulfilment status, supplier and Speedaf tracking numbers and URLs, estimated and actual delivery dates, and when tracking was last verified. Nulls mean nothing is recorded.",
    args: '{"order":"the order tracking code, e.g. NVPRE0001"}',
  },
];

/** The prompt block listing the available tools, built from the catalogue. */
export function describeTools(allowed: ReadonlySet<ToolName>): string {
  return TOOL_DEFINITIONS.filter((tool) => allowed.has(tool.name))
    .map((tool) => `- ${tool.name}(${tool.args})\n    ${tool.description}`)
    .join("\n");
}

export type ToolContext = {
  /** Admin-scoped client. RPCs re-check admin rights server-side. */
  supabase: SupabaseClient;
  now?: () => Date;
  /**
   * The surface's permission set. When present, `runTool` refuses any tool outside it
   * before touching the database — the model can never gain a capability by returning
   * JSON. Absent only in direct unit tests; every production caller passes a set.
   */
  allowed?: ReadonlySet<ToolName>;
  /**
   * The active call session, supplied by the turn route from the authenticated request —
   * never from the model. `end_current_call` needs it and does nothing without it.
   */
  callSessionId?: string;
};

export type ToolCall = {
  name: ToolName;
  args?: Record<string, unknown>;
};

/**
 * Resolves the period a time-bounded tool should report on.
 *
 * Returns the caller's dates when they parse, and a failure when they do not. It must
 * never fall back to the default silently: an unparseable date that becomes "today"
 * produces an answer about the wrong day that reads exactly like the right one.
 */
function resolvePeriod(
  args: Record<string, unknown>,
  now: Date,
  tool: string,
  defaults?: { start: Date; end: Date },
): { ok: true; start: Date; end: Date; partial: boolean; truncated: boolean } | { ok: false; result: ToolResult } {
  const base = defaults ?? lagosDayRange(now);
  const parsed = parseRange(args, { ...base, asOf: now });
  if (!parsed.ok) return { ok: false, result: failure(tool, parsed.reason, now) };

  // The shop's database starts on 11 November 2026. A range entirely before that is not a
  // zero-revenue period, it is a period that does not exist for this shop, and the reply
  // must say which rather than reporting zeros the owner could mistake for a bad month.
  if (endsBeforeShopStart(parsed.end)) {
    return {
      ok: false,
      result: failure(
        tool,
        `Zenitsu was set up on ${shopStartLabel()}, so there is no earlier data to report — this shop did not exist before then. Ask about a period from ${shopStartLabel()} onwards.`,
        now,
      ),
    };
  }

  return {
    ok: true,
    start: parsed.start,
    end: parsed.end,
    partial: isForwardLooking(parsed.end, now),
    // The range reaches back before the shop existed. The caller reports the window it
    // actually covers instead of implying a full period of trading.
    truncated: startsBeforeShopStart(parsed.start),
  };
}

/**
 * Executes a tool call.
 *
 * Never throws: a failure returns `data_available: false` with a reason, because the
 * model must be told the truth in a form it cannot mistake for a zero. Returning `null`
 * or `0` for a failed query is how assistants end up reporting that revenue was zero.
 */
export async function runTool(call: ToolCall, context: ToolContext): Promise<ToolResult> {
  const now = context.now?.() ?? new Date();

  // The permission gate, enforced here as well as in the conversation loop: the prompt
  // lists only the surface's tools, but a model can return any JSON it likes. A request
  // for a tool this surface does not offer dies here, before a single query runs.
  if (context.allowed && !context.allowed.has(call.name)) {
    return {
      tool: String(call.name),
      data_available: false,
      refused: true,
      note: `The tool "${String(call.name)}" is not available on this interface. Nothing was run for it. Use an offered tool, or tell the owner this capability is unavailable here.`,
      read_at: now.toISOString(),
    };
  }

  try {
    switch (call.name) {
      case "revenue_summary":
        return await revenueSummary(call.args ?? {}, context, now);
      case "order_status_breakdown":
        return await orderStatusBreakdown(call.args ?? {}, context, now);
      case "customer_registrations":
        return await customerRegistrations(call.args ?? {}, context, now);
      case "low_stock_products":
        return await lowStockProducts(call.args ?? {}, context, now);
      case "top_products":
        return await topProducts(call.args ?? {}, context, now);
      case "orders_needing_attention":
        return await ordersNeedingAttention(call.args ?? {}, context, now);
      case "list_catalog_products":
        return listCatalogProducts(context, now, call.args);
      case "get_current_datetime": {
        const clock = currentLagosClock(now);
        return {
          tool: "get_current_datetime",
          data_available: true,
          read_at: readAt(now),
          data: clock,
        };
      }
      case "catalog_summary":
        return await catalogSummary(context, now);
      case "preorder_fulfilment_overview":
        return await preorderFulfilmentOverview(call.args ?? {}, context, now);
      case "preorder_products_at_threshold":
        return preorderProductsAtThreshold(call.args ?? {}, context, now);
      case "preorder_product_performance":
        return preorderProductPerformance(call.args ?? {}, context, now);
      case "preorder_tracking_lookup":
        return preorderTrackingLookup(call.args ?? {}, context, now);
      case "request_approval":
        return await requestApproval(call.args ?? {}, context, now);
      case "get_approval_requests":
        return await getApprovalRequests(call.args ?? {}, context, now);
      case "end_current_call":
        return await endCurrentCall(context, now);
      default: {
        // Supplier-intelligence tools live in their own module but run through the same
        // dispatch, so a tool is either in this switch or in the supplier registry —
        // never merely mentioned in the prompt.
        const supplierResult = await runSupplierTool(call.name, call.args ?? {}, context.supabase, now);
        if (supplierResult) return supplierResult;
        return failure(String((call as ToolCall).name), "Unknown tool.", now);
      }
    }
  } catch (error) {
    // The message is deliberately generic to the model but specific in logs upstream.
    return failure(call.name, error instanceof Error ? error.message.slice(0, 200) : "Tool failed.", now);
  }
}

async function revenueSummary(args: Record<string, unknown>, context: ToolContext, now: Date): Promise<ToolResult> {
  const window = resolvePeriod(args, now, "revenue_summary");
  if (!window.ok) return window.result;
  const { start, end, truncated } = window;
  const supabase = context.supabase;

  // Four independent reads of the same window: verified revenue, status totals, the
  // settlement split and payment states. They never depend on each other, so they are
  // issued together — the owner's question should not cost four round trips.
  const [revenue, totals, split, orders] = await Promise.all([
    supabase.rpc("nextvo_admin_verified_revenue", {
      p_start: start.toISOString(),
      p_end: end.toISOString(),
    }),
    supabase.rpc("nextvo_admin_order_totals", {
      p_start: start.toISOString(),
      p_end: end.toISOString(),
    }),
    supabase.rpc("nextvo_admin_revenue_split", {
      p_start: start.toISOString(),
      p_end: end.toISOString(),
    }),
    // Payment state as recorded on the order. Explicitly labelled as NOT proof of payment.
    supabase
      .from("orders")
      .select("payment_status,total_amount_ngn")
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString()),
  ]);

  if (revenue.error)
    return failure("revenue_summary", `Verified revenue could not be read: ${revenue.error.message}`, now);
  if (totals.error) return failure("revenue_summary", `Order totals could not be read: ${totals.error.message}`, now);
  if (orders.error)
    return failure("revenue_summary", `Order payment states could not be read: ${orders.error.message}`, now);
  // The split needs its migration applied. If it is missing, revenue is still correct
  // and complete; only the pending/owed breakdown is unavailable, so the turn is not
  // failed — but the gap is named rather than shown as zeroes. Its failure is checked
  // after the reads that must succeed, exactly as it was when they ran one by one.

  const byPaymentStatus: Record<string, { count: number; order_value_ngn: number }> = {};
  for (const row of orders.data ?? []) {
    const key = String((row as { payment_status?: string }).payment_status ?? "unknown");
    const value = Number((row as { total_amount_ngn?: number }).total_amount_ngn ?? 0);
    const bucket = byPaymentStatus[key] ?? { count: 0, order_value_ngn: 0 };
    bucket.count += 1;
    bucket.order_value_ngn += value;
    byPaymentStatus[key] = bucket;
  }

  const statusCounts: Record<string, number> = {};
  for (const row of (totals.data ?? []) as Array<{ status?: string; order_count?: number }>) {
    statusCounts[String(row.status ?? "unknown")] = Number(row.order_count ?? 0);
  }

  const splitRow = split.error ? null : (split.data as Record<string, unknown>[] | null)?.[0];

  return {
    tool: "revenue_summary",
    data_available: true,
    read_at: readAt(now),
    period: period(start, end, now, truncated),
    data: {
      verified_paid_revenue_ngn: Number(revenue.data ?? 0),
      orders_by_fulfilment_status: statusCounts,
      orders_by_payment_status_not_proof_of_payment: byPaymentStatus,
      settlement: splitRow
        ? {
            pending_ngn: Number(splitRow.pending_ngn ?? 0),
            failed_ngn: Number(splitRow.failed_ngn ?? 0),
            refunded_ngn: Number(splitRow.refunded_ngn ?? 0),
            order_value_ngn: Number(splitRow.order_value_ngn ?? 0),
            outstanding_ngn: Number(splitRow.outstanding_ngn ?? 0),
            cash_on_delivery_orders_awaiting: Number(splitRow.cod_orders_awaiting ?? 0),
          }
        : null,
      settlement_unavailable: splitRow
        ? undefined
        : "The settlement split is not available; ask the owner to apply the revenue_accuracy migration.",
      definitions: {
        verified_paid_revenue_ngn:
          "Money confirmed by a payment provider webhook in this period. This is the only revenue figure.",
        orders_by_payment_status_not_proof_of_payment:
          "The status recorded on the order row. Do not treat 'paid' here as verified revenue.",
        settlement:
          "Order value is what was ordered, not what was paid. outstanding_ngn is money still owed. Cash-on-delivery orders are never revenue until a human confirms the cash.",
      },
    },
  };
}

async function orderStatusBreakdown(
  args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const window = resolvePeriod(args, now, "order_status_breakdown");
  if (!window.ok) return window.result;
  const { start, end, truncated } = window;

  // Status totals and outstanding balances are independent reads of the same window.
  const [totals, unpaid] = await Promise.all([
    context.supabase.rpc("nextvo_admin_order_totals", {
      p_start: start.toISOString(),
      p_end: end.toISOString(),
    }),
    context.supabase
      .from("orders")
      .select("id,payment_status,balance_due_ngn")
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString())
      .gt("balance_due_ngn", 0),
  ]);
  if (totals.error) return failure("order_status_breakdown", totals.error.message, now);
  if (unpaid.error) return failure("order_status_breakdown", unpaid.error.message, now);

  return {
    tool: "order_status_breakdown",
    data_available: true,
    read_at: readAt(now),
    period: period(start, end, now, truncated),
    data: {
      by_status: totals.data ?? [],
      orders_with_balance_due: (unpaid.data ?? []).length,
    },
  };
}

async function customerRegistrations(
  args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const window = resolvePeriod(args, now, "customer_registrations");
  if (!window.ok) return window.result;
  const { start, end, truncated } = window;

  // The admin RPC pages auth.users through a definer function; there is no direct read.
  const customers = await context.supabase.rpc("nextvo_admin_list_customers", {
    p_query: null,
    p_limit: 200,
    p_offset: 0,
  });
  if (customers.error) return failure("customer_registrations", customers.error.message, now);

  const rows = (customers.data ?? []) as Array<{ id: string; email?: string; full_name?: string; created_at: string }>;
  const inPeriod = rows.filter((row) => {
    const created = Date.parse(row.created_at);
    return created >= start.getTime() && created < end.getTime();
  });

  return {
    tool: "customer_registrations",
    data_available: true,
    read_at: readAt(now),
    period: period(start, end, now, truncated),
    data: {
      registrations_in_period: inPeriod.length,
      // Named so the model can offer a warm acknowledgement without exposing more than needed.
      recent: inPeriod.slice(0, 5).map((row) => ({
        name: row.full_name?.trim() || "Unnamed",
        registered_at: row.created_at,
      })),
      // The RPC caps at the requested limit; say so rather than implying a total.
      note:
        rows.length >= 200
          ? "The customer list was read up to a 200-row page; the count may be a lower bound."
          : undefined,
    },
  };
}

async function lowStockProducts(args: Record<string, unknown>, context: ToolContext, now: Date): Promise<ToolResult> {
  const thresholdRaw = Number(args.threshold);
  const threshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? Math.floor(thresholdRaw) : 5;

  // Two independent reads of the same question — what is running low in the store — so
  // they run in series only if one fails. The variant read is supplementary by design:
  // if it fails, the product rows are still real and the gap is named, never implied away.
  const VARIANT_SCAN_CAP = 500;
  const [products, variants] = await Promise.all([
    context.supabase
      .from("products")
      .select("id,name,stock_quantity,price_ngn,active")
      .eq("active", true)
      .lte("stock_quantity", threshold)
      .order("stock_quantity", { ascending: true })
      .limit(25),
    context.supabase
      .from("product_variants")
      .select("id,product_id,label,sku,stock_quantity,active,product:products(id,name,stock_quantity,active)")
      .eq("active", true)
      .order("stock_quantity", { ascending: true })
      .limit(VARIANT_SCAN_CAP),
  ]);

  if (products.error) return failure("low_stock_products", products.error.message, now);

  type VariantRow = {
    id: string;
    product_id: string;
    label?: string;
    sku?: string | null;
    stock_quantity?: number;
    product?: { id?: string; name?: string; stock_quantity?: number; active?: boolean } | null;
  };
  const variantRows: VariantRow[] | null = variants.error ? null : ((variants.data ?? []) as VariantRow[]);
  const scanTruncated = variantRows !== null && variantRows.length >= VARIANT_SCAN_CAP;

  // Variant stock at or below the threshold, so "what is running low" covers options too.
  const variantStock =
    variantRows === null
      ? null
      : variantRows
          .filter((row) => Number(row.stock_quantity ?? 0) <= threshold)
          .map((row) => ({
            variant_id: row.id,
            product_id: row.product_id,
            product_name: row.product?.name ?? "Unknown product",
            label: row.label ?? "Option",
            sku: row.sku ?? null,
            stock_quantity: Number(row.stock_quantity ?? 0),
          }));

  // Products whose own stock row disagrees with the sum of their active variants. Only
  // computable from a complete scan — a partial one would invent the disagreement.
  let stockIssues: Array<Record<string, unknown>> | null = null;
  if (variantRows !== null && !scanTruncated) {
    const byProduct = new Map<string, { name: string; productStock: number; variantSum: number; active: boolean }>();
    for (const row of variantRows) {
      const product = row.product;
      if (!product?.id) continue;
      const id = String(product.id);
      const entry = byProduct.get(id) ?? {
        name: String(product.name ?? "Unknown product"),
        productStock: Number(product.stock_quantity ?? 0),
        variantSum: 0,
        active: Boolean(product.active),
      };
      entry.variantSum += Number(row.stock_quantity ?? 0);
      byProduct.set(id, entry);
    }
    stockIssues = [...byProduct.entries()]
      .filter(([, entry]) => entry.active && entry.productStock !== entry.variantSum)
      .map(([id, entry]) => ({
        product_id: id,
        name: entry.name,
        product_stock: entry.productStock,
        active_variant_stock: entry.variantSum,
        issue:
          entry.variantSum > entry.productStock
            ? "active variants hold more stock than the product row shows"
            : "the product row shows more stock than its active variants hold",
      }));
  }

  return {
    tool: "low_stock_products",
    data_available: true,
    read_at: readAt(now),
    data: {
      threshold,
      products: products.data ?? [],
      variant_stock: variantStock,
      stock_issues: stockIssues,
      note: "This is NEXTVO's own store stock only. Supplier listing availability is separate supplier data and is never mixed into these numbers. A missing variant read is reported as unavailable, not as zero.",
      ...(variants.error ? { variant_note: `Variant stock could not be read (${variants.error.message}).` } : {}),
      ...(scanTruncated
        ? {
            variant_note: `Variant stock was scanned up to ${VARIANT_SCAN_CAP} rows, so stock issues were not computed rather than reported from a partial scan.`,
          }
        : {}),
    },
  };
}

type CatalogListArgs = {
  status?: unknown;
  search?: unknown;
  page?: unknown;
  page_size?: unknown;
};

/**
 * Lists real catalogue rows with exact, page-independent totals.
 *
 * Every figure comes from `public.products` count queries (`count: "exact"`) — never
 * from the length of a page — so pagination can never lie about how many products
 * exist. Rows are mapped field by field: a column that is null is omitted from the
 * payload rather than filled with a guess. The `source` line exists so the model can
 * tell the owner exactly where the numbers came from, and the note keeps supplier
 * discoveries and the import-review queue — which live in their own tables — out of
 * what this tool reports.
 */
async function listCatalogProducts(context: ToolContext, now: Date, rawArgs: unknown): Promise<ToolResult> {
  const args = (rawArgs ?? {}) as CatalogListArgs;
  const status = args.status === "active" || args.status === "inactive" ? args.status : "all";
  const search =
    typeof args.search === "string"
      ? args.search
          .replace(/[%_,()]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 100)
      : "";
  const page =
    typeof args.page === "number" && Number.isFinite(args.page) && args.page >= 1 ? Math.floor(args.page) : 1;
  const pageSize =
    typeof args.page_size === "number" && Number.isFinite(args.page_size) && args.page_size >= 1 && args.page_size <= 50
      ? Math.floor(args.page_size)
      : 12;

  const [totalResult, activeResult, inactiveResult] = await Promise.all([
    context.supabase.from("products").select("id", { count: "exact", head: true }),
    context.supabase.from("products").select("id", { count: "exact", head: true }).eq("active", true),
    context.supabase.from("products").select("id", { count: "exact", head: true }).eq("active", false),
  ]);
  const countFailure = [totalResult, activeResult, inactiveResult].find((entry) => entry.error);
  if (countFailure?.error) return failure("list_catalog_products", countFailure.error.message, now);
  if (totalResult.count === null) {
    return failure("list_catalog_products", "The catalogue total could not be read.", now);
  }

  const from = (page - 1) * pageSize;
  let pageQuery = context.supabase
    .from("products")
    .select("id,name,category_id,subcategory_id,description,price_ngn,stock_quantity,active,created_at,image_url", {
      count: "exact",
    });
  if (status !== "all") pageQuery = pageQuery.eq("active", status === "active");
  if (search) pageQuery = pageQuery.ilike("name", `%${search}%`);
  const { data, error, count } = await pageQuery
    .order("created_at", { ascending: false })
    .range(from, from + pageSize - 1);
  if (error) return failure("list_catalog_products", error.message, now);

  const rows = (data ?? []) as Array<Record<string, unknown>>;

  // Resolve category/subcategory names only for ids the page actually returned.
  const categoryIds = [
    ...new Set(
      rows.map((row) => row.category_id).filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const subcategoryIds = [
    ...new Set(
      rows.map((row) => row.subcategory_id).filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const nameMap = new Map<string, string>();
  if (categoryIds.length > 0) {
    const cats = await context.supabase.from("categories").select("id,name").in("id", categoryIds);
    if (cats.error) return failure("list_catalog_products", cats.error.message, now);
    for (const row of (cats.data ?? []) as Array<{ id: string; name: string }>) nameMap.set(`c:${row.id}`, row.name);
  }
  if (subcategoryIds.length > 0) {
    const subs = await context.supabase.from("subcategories").select("id,name").in("id", subcategoryIds);
    if (subs.error) return failure("list_catalog_products", subs.error.message, now);
    for (const row of (subs.data ?? []) as Array<{ id: string; name: string }>) nameMap.set(`s:${row.id}`, row.name);
  }

  const products = rows.map((row) => {
    const mapped: Record<string, unknown> = {
      id: row.id,
      name: row.name,
      selling_price_ngn: row.price_ngn === null || row.price_ngn === undefined ? null : Number(row.price_ngn),
      stock_quantity: Number(row.stock_quantity ?? 0),
      active: row.active === true,
      created_at: row.created_at,
    };
    if (typeof row.description === "string" && row.description.trim()) mapped.description = row.description;
    if (typeof row.image_url === "string" && row.image_url.trim()) mapped.image_url = row.image_url;
    if (typeof row.category_id === "string") {
      const name = nameMap.get(`c:${row.category_id}`);
      if (name) mapped.category = name;
    }
    if (typeof row.subcategory_id === "string") {
      const name = nameMap.get(`s:${row.subcategory_id}`);
      if (name) mapped.subcategory = name;
    }
    return mapped;
  });

  const filteredTotal = count ?? 0;
  const totalPages = filteredTotal === 0 ? 0 : Math.ceil(filteredTotal / pageSize);
  const filterNote =
    status === "all" && !search
      ? ""
      : ` Counts are for the current filter (status=${status}${search ? `, search="${search}"` : ""}); catalog_total_active and catalog_total_inactive are the unfiltered catalogue.`;

  return {
    tool: "list_catalog_products",
    data_available: true,
    read_at: readAt(now),
    data: {
      products,
      pagination: {
        page,
        page_size: pageSize,
        returned: products.length,
        total_records: filteredTotal,
        catalog_total_active: activeResult.count ?? 0,
        catalog_total_inactive: inactiveResult.count ?? 0,
        total_pages: totalPages,
        more: page < totalPages,
      },
      source: "public.products — the NEXTVO storefront catalogue only.",
      note: `Supplier discoveries, crawled offers and import-review items are not NEXTVO products and are never included here.${filterNote}${products.length === 0 && filteredTotal === 0 ? " The filter matched zero products." : ""}`,
    },
  };
}

/**
 * Counts the catalogue, and says plainly that a catalogue is not a sales figure.
 *
 * Asked "how many products do we have", the assistant had no tool that could answer, so it
 * guessed — it once reported 42 against a catalogue of 18. The reply carries an explicit
 * reminder because the model is what turns these numbers into prose, and the most common
 * error is to treat a listed price as money received.
 */
async function catalogSummary(context: ToolContext, now: Date): Promise<ToolResult> {
  const [total, active, inactive] = await Promise.all([
    context.supabase.from("products").select("id", { count: "exact", head: true }),
    context.supabase.from("products").select("id", { count: "exact", head: true }).eq("active", true),
    context.supabase.from("products").select("id", { count: "exact", head: true }).eq("active", false),
  ]);

  const failed = [total, active, inactive].find((entry) => entry.error);
  if (failed?.error) return failure("catalog_summary", failed.error.message, now);
  if (total.count === null) return failure("catalog_summary", "The catalogue count could not be read.", now);

  return {
    tool: "catalog_summary",
    data_available: true,
    read_at: readAt(now),
    data: {
      total_products: total.count,
      active_products: active.count ?? 0,
      inactive_products: inactive.count ?? 0,
      source: "public.products — exact count queries, never a page estimate.",
      note: "These are catalogue counts only. They are not sales, and no revenue is implied by a product existing.",
    },
  };
}

async function topProducts(args: Record<string, unknown>, context: ToolContext, now: Date): Promise<ToolResult> {
  const window = resolvePeriod(args, now, "top_products", {
    start: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
    end: now,
  });
  if (!window.ok) return window.result;
  const { start, end, truncated } = window;
  const limitRaw = Number(args.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 20) : 10;

  // Aggregated in SQL. Paging order_items and summing here would undercount once the
  // store passes the page size, and the answer would get quietly worse as it grew.
  const result = await context.supabase.rpc("nextvo_admin_top_products", {
    p_start: start.toISOString(),
    p_end: end.toISOString(),
    p_limit: limit,
  });
  if (result.error) return failure("top_products", result.error.message, now);

  const rows = (result.data ?? []) as Array<{ product_name?: string; units_sold?: number; gross_ngn?: number }>;

  return {
    tool: "top_products",
    data_available: true,
    read_at: readAt(now),
    period: period(start, end, now, truncated),
    data: {
      top: rows.map((row) => ({
        product_name: row.product_name ?? "Unknown product",
        units_sold: Number(row.units_sold ?? 0),
        gross_ngn: Number(row.gross_ngn ?? 0),
      })),
      revenue_basis: "gross",
      excludes: "cancelled orders",
      note:
        rows.length === 0
          ? "No sales were recorded in this period. That is a real zero, not a failed read."
          : "Gross line value of ordered items. This is not verified revenue - an order can be placed and never paid for.",
    },
  };
}

async function ordersNeedingAttention(
  args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const limitRaw = Number(args.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 25) : 10;

  const orders = await context.supabase
    .from("orders")
    .select("id,tracking_code,customer_name,status,payment_status,balance_due_ngn,total_amount_ngn,created_at")
    .gt("balance_due_ngn", 0)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (orders.error) return failure("orders_needing_attention", orders.error.message, now);

  return {
    tool: "orders_needing_attention",
    data_available: true,
    read_at: readAt(now),
    data: {
      orders_with_balance_due: orders.data ?? [],
      note: "A non-zero balance means money is still owed. payment_status alone is not proof of payment.",
    },
  };
}

/**
 * The only write-shaped tool: it records a request, it does not perform the action.
 *
 * Kept in this file rather than a separate one so that a reader auditing "what can this
 * assistant change" sees the whole surface in one place.
 */
async function requestApproval(args: Record<string, unknown>, context: ToolContext, now: Date): Promise<ToolResult> {
  const action = typeof args.action === "string" ? args.action.trim().slice(0, 80) : "";
  const summary = typeof args.summary === "string" ? args.summary.trim().slice(0, 500) : "";
  const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 1000) : "";
  const costRaw = args.estimated_cost_ngn;
  const estimated = typeof costRaw === "number" && Number.isFinite(costRaw) ? costRaw : null;

  if (!action || !summary) {
    return failure("request_approval", "An approval request needs an action and a one-line summary.", now);
  }

  const insert = await context.supabase
    .from("nextvo_zenitsu_approvals")
    .insert({
      action,
      summary,
      reason,
      estimated_cost_ngn: estimated,
      status: "pending",
      requested_at: now.toISOString(),
    })
    .select("id")
    .single();

  if (insert.error) {
    // The table may not exist yet. Say so rather than telling the owner a request was filed.
    return failure(
      "request_approval",
      `The approval request could not be recorded (${insert.error.message}). Apply the Zenitsu migration, then ask again.`,
      now,
    );
  }

  return {
    tool: "request_approval",
    data_available: true,
    read_at: readAt(now),
    data: {
      approval_id: (insert.data as { id?: string })?.id ?? null,
      status: "pending",
      note: "The request is awaiting the owner in the approval centre. The action has NOT been performed.",
    },
  };
}

/**
 * Reads approval requests so ZENITSU can tell the owner what is waiting and what the
 * owner already decided. It reads decisions; it never makes one and never performs the
 * approved action — execution of approvals is out of scope for the assistant entirely.
 */
async function getApprovalRequests(
  args: Record<string, unknown>,
  context: ToolContext,
  now: Date,
): Promise<ToolResult> {
  const status =
    typeof args.status === "string" && /^(pending|approved|rejected|expired)$/.test(args.status)
      ? args.status
      : "pending";
  const limitRaw = Number(args.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 25) : 10;

  const { data, error } = await context.supabase
    .from("nextvo_zenitsu_approvals")
    .select(
      "id,action,summary,reason,estimated_cost_ngn,status,requested_at,decided_at,decided_by,decision_note,executed_at",
    )
    .eq("status", status)
    .order("requested_at", { ascending: false })
    .limit(limit);

  if (error) {
    return failure(
      "get_approval_requests",
      `Approval requests could not be read (${error.message}). Do not claim any status — nothing is known until this read succeeds.`,
      now,
    );
  }

  return {
    tool: "get_approval_requests",
    data_available: true,
    read_at: readAt(now),
    data: {
      status,
      requests: data ?? [],
      note: "Read from the owner's approval centre. Only the owner decides; a decision recorded here was made by the owner, and even an approved request does not mean the action has been performed.",
    },
  };
}

/**
 * Hangs up the active call — the only tool that changes the session itself.
 *
 * The session id comes from the server context (the authenticated turn route), never
 * from the model's arguments, so this can only ever end the call it is running inside.
 * It reuses `nextvo_call_end`, which is admin-gated, ownership-scoped and idempotent:
 * repeating it on an already-ended session is safe and reports the same truth.
 */
async function endCurrentCall(context: ToolContext, now: Date): Promise<ToolResult> {
  const sessionId = context.callSessionId;
  if (!sessionId) {
    return failure(
      "end_current_call",
      "There is no active call on this interface, so nothing can be ended. This tool only works inside a voice call.",
      now,
    );
  }

  const existing = await context.supabase
    .from("nextvo_call_sessions")
    .select("id,status,ended_at,ended_reason")
    .eq("id", sessionId)
    .maybeSingle();

  if (existing.error) {
    return failure("end_current_call", `The call could not be verified (${existing.error.message}).`, now);
  }
  if (!existing.data) {
    return failure("end_current_call", "That call does not exist, so there is nothing to end.", now);
  }

  const row = existing.data as { ended_at?: string | null; ended_reason?: string | null };
  if (row.ended_at) {
    return {
      tool: "end_current_call",
      data_available: true,
      read_at: readAt(now),
      data: {
        ended: true,
        already_ended: true,
        session_id: sessionId,
        ended_at: row.ended_at,
        note: "This call had already ended. No further speech will follow.",
      },
    };
  }

  // Reuse the RPC the red End Call button already uses: it validates the reason, scopes
  // the update to this admin's own session, and coalesces ended_at so a repeat call is
  // harmless. "owner" is the recorded reason because the owner asked for the goodbye.
  const ended = await context.supabase.rpc("nextvo_call_end", { p_id: sessionId, p_reason: "owner" });
  if (ended.error) {
    return failure(
      "end_current_call",
      `The call could not be ended (${ended.error.message}). Do not tell the owner the call has ended.`,
      now,
    );
  }

  return {
    tool: "end_current_call",
    data_available: true,
    read_at: readAt(now),
    data: {
      ended: true,
      session_id: sessionId,
      ended_reason: "owner",
      note: "The call has ended. Say a short goodbye as the final words; nothing further will be spoken or heard.",
    },
  };
}

/** Small helper so every result carries the same read timestamp shape. */
function readAt(now: Date): string {
  return now.toISOString();
}
