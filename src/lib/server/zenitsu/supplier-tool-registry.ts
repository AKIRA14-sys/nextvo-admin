/**
 * Registers the supplier-intelligence tools in the existing Zenitsu tool layer.
 *
 * This file is intentionally small: tools.ts owns the contract, this file adds the new
 * names to the catalogue and wires their implementations into a dispatch that mirrors
 * runTool. Validation, error handling and honest data_available live in supplier-tools.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolResult } from "./tools";
import {
  toolDiscoverSupplierProducts,
  toolGetCrawlerStatus,
  toolGetProductImportReviews,
  toolMatchResearchedProducts,
  toolPrepareProductImport,
  toolSearchWebProducts,
  type DiscoveryArgs,
  type MatchArgs,
  type PrepareImportArgs,
  type WebResearchArgs,
} from "./supplier-tools";

export const SUPPLIER_TOOL_NAMES = [
  "search_web_products",
  "discover_supplier_products",
  "match_researched_products",
  "prepare_product_import",
  "get_product_import_reviews",
  "get_crawler_status",
] as const;

export type SupplierToolName = (typeof SUPPLIER_TOOL_NAMES)[number];

export const SUPPLIER_TOOL_DEFINITIONS: Array<{
  name: SupplierToolName;
  description: string;
  args: string;
  kind: "read" | "prepare";
}> = [
  {
    name: "search_web_products",
    kind: "read",
    description:
      "Search the wider web (Tavily) for product research: discovery, prices, demand and trends. Returns evidence with source links. Web research is NOT supplier data. A search trend is not a verified sale.",
    args: '{"query": string, "category"?: string}',
  },
  {
    name: "discover_supplier_products",
    kind: "read",
    description:
      "Crawl our authorised supplier sources (Ebizan locally; an international source when configured) and store structured supplier products. Use this for supplier listings, not general market research.",
    args: '{"query"?: string, "category"?: string, "source"?: "ebizan"|"international"|"all"}',
  },
  {
    name: "match_researched_products",
    kind: "read",
    description:
      "Match previously researched products against stored supplier products. Classifies each as exact, strong, possible or no reliable match, using names, brands, models and descriptions, never image similarity alone.",
    args: '{"researchId": string, "findings": [{"name": string, "brand"?, "model"?, "description"?}]}',
  },
  {
    name: "prepare_product_import",
    kind: "prepare",
    description:
      "Prepare an import candidate from a stored supplier product and send it to the Product Import Review queue. Nothing is published, priced or purchased. The owner must review and approve.",
    args: '{"supplierProductId": string, "researchId"?: string}',
  },
  {
    name: "get_product_import_reviews",
    kind: "read",
    description: "Read the product import review queue and the state of each candidate.",
    args: '{"status"?: "pending_review"|"approved"|"rejected"|"all"}',
  },
  {
    name: "get_crawler_status",
    kind: "read",
    description: "Show recent supplier crawler runs: what was searched, what was found, and what failed.",
    args: "{} — no arguments",
  },
];

export type SupplierToolCall = {
  name: SupplierToolName;
  args?: Record<string, unknown>;
};

/**
 * Dispatch for the new tools. Mirrors runTool's shape so the conversation loop can treat
 * both tool families identically, including partial-failure isolation.
 */
export async function runSupplierTool(
  call: SupplierToolCall,
  context: { supabase: SupabaseClient; adminId: string },
): Promise<ToolResult> {
  try {
    switch (call.name) {
      case "search_web_products":
        return await toolSearchWebProducts(
          context.supabase,
          context.adminId,
          (call.args ?? {}) as unknown as WebResearchArgs,
        );
      case "discover_supplier_products":
        return await toolDiscoverSupplierProducts(context.supabase, (call.args ?? {}) as DiscoveryArgs);
      case "match_researched_products":
        return await toolMatchResearchedProducts(context.supabase, (call.args ?? {}) as unknown as MatchArgs);
      case "prepare_product_import":
        return await toolPrepareProductImport(
          context.supabase,
          context.adminId,
          (call.args ?? {}) as unknown as PrepareImportArgs,
        );
      case "get_product_import_reviews":
        return await toolGetProductImportReviews(context.supabase, context.adminId, call.args ?? {});
      case "get_crawler_status":
        return await toolGetCrawlerStatus(context.supabase);
      default: {
        const exhaustive: never = call.name;
        return {
          tool: String(exhaustive),
          data_available: false,
          note: "Unknown supplier tool.",
          read_at: new Date().toISOString(),
        };
      }
    }
  } catch (error) {
    return {
      tool: call.name,
      data_available: false,
      note: "Tool failed: " + (error instanceof Error ? error.message.slice(0, 200) : "unknown error"),
      read_at: new Date().toISOString(),
    };
  }
}
