import {
  BarChart3,
  Bike,
  Bot,
  BookOpen,
  Boxes,
  BrainCircuit,
  CircleDollarSign,
  ClipboardCheck,
  ClipboardList,
  CreditCard,
  FolderTree,
  Globe,
  House,
  Container,
  Package,
  PackageSearch,
  Phone,
  Plus,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  ToggleRight,
  TrendingDown,
  Truck,
  Users,
  type LucideIcon,
} from "lucide-react";

/**
 * The admin navigation, as data.
 *
 * Kept out of `AdminShell` so the structure — groups, hrefs, active-match rules — can be
 * unit-tested without importing React, Next's router, or the browser Supabase client.
 * The shell renders this; it does not own it.
 */
export type AdminNavGroup = "STORE" | "OPERATIONS" | "INSIGHTS" | "MANAGE" | "ASSISTANT";

export type AdminNavItem = {
  label: string;
  href: string;
  icon: LucideIcon;
  group: AdminNavGroup;
};

/** Rendered top to bottom. The sidebar, drawer and breadcrumb all read this order. */
export const ADMIN_NAV_GROUPS: readonly AdminNavGroup[] = ["STORE", "OPERATIONS", "INSIGHTS", "MANAGE", "ASSISTANT"];

export const adminNav: readonly AdminNavItem[] = [
  // STORE
  { label: "Dashboard", href: "/dashboard", icon: House, group: "STORE" },
  { label: "Products", href: "/products", icon: Package, group: "STORE" },
  { label: "Import Products", href: "/import", icon: Plus, group: "STORE" },
  { label: "Categories", href: "/categories", icon: FolderTree, group: "STORE" },
  // OPERATIONS
  { label: "Inventory", href: "/inventory", icon: Boxes, group: "OPERATIONS" },
  { label: "Orders", href: "/orders", icon: ClipboardList, group: "OPERATIONS" },
  { label: "Pre-Orders", href: "/preorders", icon: PackageSearch, group: "OPERATIONS" },
  { label: "Pre-Order Orders", href: "/preorders/orders", icon: Container, group: "OPERATIONS" },
  { label: "Payments", href: "/payments", icon: CreditCard, group: "OPERATIONS" },
  { label: "Customers", href: "/customers", icon: Users, group: "OPERATIONS" },
  { label: "Riders", href: "/riders", icon: Bike, group: "OPERATIONS" },
  // INSIGHTS
  { label: "Profit Calculator", href: "/profit", icon: CircleDollarSign, group: "INSIGHTS" },
  { label: "Margin Watch", href: "/margin", icon: TrendingDown, group: "INSIGHTS" },
  { label: "Analytics", href: "/analytics", icon: BarChart3, group: "INSIGHTS" },
  // MANAGE
  { label: "Storefront Control", href: "/storefront-settings", icon: ToggleRight, group: "MANAGE" },
  { label: "Delivery Zones", href: "/shipping-zones", icon: Truck, group: "MANAGE" },
  { label: "Customer Reviews", href: "/reviews", icon: Star, group: "MANAGE" },
  { label: "Store Settings", href: "/settings", icon: Settings, group: "MANAGE" },
  { label: "Admin Account", href: "/account", icon: ShieldCheck, group: "MANAGE" },
  // ASSISTANT — ZENITSU and its approval centre together, instead of four entries
  // buried at the bottom of MANAGE. Approvals belong here: they are the owner's
  // decisions on what the assistant asked to do.
  { label: "Zenitsu Chat", href: "/zenitsu", icon: Bot, group: "ASSISTANT" },
  { label: "Call Zenitsu", href: "/zenitsu/call", icon: Phone, group: "ASSISTANT" },
  { label: "Zenitsu Suppliers", href: "/zenitsu/suppliers", icon: Globe, group: "ASSISTANT" },
  { label: "Zenitsu Settings", href: "/zenitsu/settings", icon: SlidersHorizontal, group: "ASSISTANT" },
  { label: "AI Management", href: "/ai-management", icon: BrainCircuit, group: "ASSISTANT" },
  { label: "Zenitsu Knowledge", href: "/zenitsu/knowledge", icon: BookOpen, group: "ASSISTANT" },
  { label: "Approvals", href: "/approvals", icon: ClipboardCheck, group: "ASSISTANT" },
];

/**
 * The mobile quick bar, chosen by href rather than by array position.
 *
 * The old code indexed into the sidebar array (`nav[5]`, `nav[6]`), so reordering the
 * sidebar silently changed what appeared on phones. Hrefs survive any reorder.
 */
const BOTTOM_HREFS = ["/dashboard", "/products", "/orders", "/payments"] as const;

export const bottomNav: readonly AdminNavItem[] = BOTTOM_HREFS.map((href) => {
  const item = adminNav.find((entry) => entry.href === href);
  // Every quick-bar destination exists in the sidebar by construction; a typo in
  // BOTTOM_HREFS would surface here at module load, not as a blank phone nav.
  if (!item) throw new Error(`bottom nav href not in adminNav: ${href}`);
  return item;
});

/**
 * The one item that should read as active for a pathname — the most specific match.
 *
 * Without this, `/zenitsu/suppliers` lit up both "Zenitsu Chat" (prefix match) and
 * "Zenitsu Suppliers", and the breadcrumb reported the wrong page. Longest href wins,
 * so exactly one entry is ever active.
 */
export function navActiveHref(pathname: string): string {
  let best = "";
  for (const item of adminNav) {
    const matches = pathname === item.href || pathname.startsWith(`${item.href}/`);
    if (matches && item.href.length > best.length) best = item.href;
  }
  return best;
}

/** The active item with its group, for the topbar breadcrumb. Falls back to Dashboard. */
export function navCurrent(pathname: string): { label: string; group: AdminNavGroup } {
  const active = navActiveHref(pathname);
  const item = adminNav.find((entry) => entry.href === active);
  return item ? { label: item.label, group: item.group } : { label: "Dashboard", group: "STORE" };
}
