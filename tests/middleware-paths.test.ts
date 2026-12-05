import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PROTECTED_PATHS } from "../src/middleware";

const adminRoot = join(process.cwd(), "src", "app", "(admin)");

function adminRoutes(directory = adminRoot, prefix = ""): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const full = join(directory, entry);
    if (!statSync(full).isDirectory()) return [];
    // Route groups in parentheses do not affect the URL; dynamic segments map
    // to their parent prefix ("[id]" -> /products).
    if (entry.startsWith("[")) return [];
    if (entry.startsWith("(")) return adminRoutes(full, prefix);
    return [`${prefix}/${entry}`, ...adminRoutes(full, `${prefix}/${entry}`)];
  });
}

test("every admin route is protected by middleware", () => {
  // Regression: /payments shipped without being added to protectedPaths, leaving
  // it guarded by the (admin) layout alone. New routes must be added here too.
  const routes = adminRoutes();
  assert.ok(routes.includes("/payments"), "the filesystem scan must find the payments route");

  const unprotected = routes.filter(
    (route) => !PROTECTED_PATHS.some((path) => route === path || route.startsWith(`${path}/`)),
  );
  assert.deepEqual(unprotected, [], `admin routes missing from PROTECTED_PATHS: ${unprotected.join(", ")}`);
});

test("protected paths are unique and normalised", () => {
  assert.equal(new Set(PROTECTED_PATHS).size, PROTECTED_PATHS.length);
  for (const path of PROTECTED_PATHS) {
    assert.match(path, /^\/[a-z-]+$/, `${path} must be a lowercase single-segment path`);
  }
});
