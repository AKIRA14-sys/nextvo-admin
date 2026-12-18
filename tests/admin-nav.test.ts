/**
 * Admin navigation — structure, active-match rules, and the shell's accessibility.
 *
 * The failures these tests exist for:
 *
 * - four ZENITSU entries buried at the bottom of a ten-item MANAGE group, with the
 *   approval centre scattered among unrelated settings;
 * - `/zenitsu/suppliers` lighting up both "Zenitsu" and "Zenitsu Suppliers" (prefix
 *   match), with the breadcrumb reporting the wrong page;
 * - the mobile quick bar selected by array position (`nav[5]`), so reordering the
 *   sidebar silently changed what phones saw;
 * - a drawer that only a mouse could close and active links with no `aria-current`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ADMIN_NAV_GROUPS, adminNav, bottomNav, navActiveHref, navCurrent } from "../src/lib/admin-nav";

const shell = () => readFileSync(join(process.cwd(), "src", "components", "AdminShell.tsx"), "utf8");

test("ZENITSU and its approval centre live in their own group", () => {
  assert.deepEqual(
    ADMIN_NAV_GROUPS,
    ["STORE", "OPERATIONS", "INSIGHTS", "MANAGE", "ASSISTANT"],
    "five groups, assistant last",
  );

  const assistant = adminNav.filter((item) => item.group === "ASSISTANT");
  assert.deepEqual(
    assistant.map((item) => item.href),
    [
      "/zenitsu",
      "/zenitsu/call",
      "/zenitsu/suppliers",
      "/zenitsu/settings",
      "/ai-management",
      "/zenitsu/knowledge",
      "/approvals",
    ],
    "chat, call, suppliers, settings, AI management, knowledge and the approval centre together",
  );

  // Every item belongs to a declared group, and hrefs are unique — a duplicate href
  // would make the active-match rule ambiguous.
  for (const item of adminNav) {
    assert.ok(ADMIN_NAV_GROUPS.includes(item.group), `${item.label} has a declared group`);
  }
  const hrefs = adminNav.map((item) => item.href);
  assert.equal(new Set(hrefs).size, hrefs.length, "no duplicate hrefs");
});

test("exactly one item is active for any pathname — the most specific one", () => {
  // The bug: /zenitsu/suppliers used to match both "/zenitsu" and itself.
  assert.equal(navActiveHref("/zenitsu/suppliers"), "/zenitsu/suppliers");
  assert.equal(navActiveHref("/zenitsu/call"), "/zenitsu/call");
  assert.equal(navActiveHref("/zenitsu/settings"), "/zenitsu/settings");
  assert.equal(navActiveHref("/zenitsu"), "/zenitsu");
  // Nested editor routes resolve to their section, not to nothing.
  assert.equal(navActiveHref("/products/new"), "/products");
  assert.equal(navActiveHref("/orders/abc"), "/orders");
  // A page outside the nav lights nothing — and never a false neighbour.
  assert.equal(navActiveHref("/login"), "");
  assert.equal(navActiveHref("/zenitsu-not-a-page"), "");
});

test("the breadcrumb reports the real page and its group", () => {
  assert.deepEqual(navCurrent("/zenitsu/suppliers"), { label: "Zenitsu Suppliers", group: "ASSISTANT" });
  assert.deepEqual(navCurrent("/approvals"), { label: "Approvals", group: "ASSISTANT" });
  assert.deepEqual(navCurrent("/analytics"), { label: "Analytics", group: "INSIGHTS" });
  // Unknown paths keep the old, honest fallback.
  assert.deepEqual(navCurrent("/nowhere"), { label: "Dashboard", group: "STORE" });
});

test("the mobile quick bar is chosen by href, not by array position", () => {
  assert.deepEqual(
    bottomNav.map((item) => item.label),
    ["Dashboard", "Products", "Orders", "Payments"],
  );
  // Each quick-bar entry is a real sidebar item — the module throws at load if not.
  for (const item of bottomNav) {
    assert.ok(adminNav.includes(item), `${item.label} exists in the sidebar`);
  }
});

test("the shell marks the active page for screen readers and labels its landmarks", () => {
  const source = shell();

  // Landmarks: sidebar and quick-bar are navigation regions with names.
  assert.match(source, /aria-label="Main navigation"/);
  assert.match(source, /aria-label="Quick links"/);

  // The active link carries aria-current — both in the sidebar links and the bottom bar.
  assert.match(source, /aria-current=\{active \? "page" : undefined\}/);

  // The drawer is a modal dialog that Escape closes, not a mouse-only panel.
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /event\.key === "Escape"/);

  // The breadcrumb shows the group as well as the page.
  assert.match(source, /\{current\.group\}/);
  assert.match(source, /\{current\.label\}/);

  // The shell renders the shared data rather than keeping a private copy.
  assert.match(source, /from "@\/lib\/admin-nav"/);
  assert.match(source, /ADMIN_NAV_GROUPS\.map/);
});
