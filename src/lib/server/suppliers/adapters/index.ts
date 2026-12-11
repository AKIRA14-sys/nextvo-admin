/**
 * The adapter registry.
 *
 * Adding a source must never mean editing the crawler. A new marketplace is a new file
 * here plus one entry in `ADAPTERS`; the orchestrator, the database writer and every
 * ZENITSU tool discover it through this map. The two sources below are deliberately of
 * different *kinds* — one public, one signed — so the registry shape is proven to hold
 * both before a third is added.
 */

import { ebizan } from "./ebizan";
import { international } from "./international";
import type { SupplierAdapter, SupplierSourceId } from "../types";

export const ADAPTERS: Record<SupplierSourceId, SupplierAdapter> = {
  ebizan,
  international,
};

export const SOURCE_IDS = Object.keys(ADAPTERS) as SupplierSourceId[];

export function getAdapter(id: string): SupplierAdapter | null {
  return (ADAPTERS as Record<string, SupplierAdapter | undefined>)[id] ?? null;
}

export { createEbizanAdapter } from "./ebizan";
export { createInternationalAdapter, readIntlConfig, buildSignedUrl, signRequest } from "./international";
