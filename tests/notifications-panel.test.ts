import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * The header bell is the admin's notifications surface: it may only read, it must
 * speak the migration's exact status vocabulary, and it must never duplicate the
 * mobile settings screen's rule-editing. Static checks — the panel needs a live
 * admin session to render data.
 */

const SHELL = readFileSync("src/components/AdminShell.tsx", "utf8");
const BELL = readFileSync("src/components/NotificationBell.tsx", "utf8");
const MIGRATION = readFileSync("supabase/migrations/20261207210000_nextvo_zenitsu_notifications.sql", "utf8");

test("the disabled placeholder is gone — the bell is the real panel now", () => {
  assert.ok(!SHELL.includes("Notifications are not enabled in this version"), "the old placeholder title must go");
  assert.match(SHELL, /<NotificationBell \/>/, "both header slots render the panel");
  assert.equal((SHELL.match(/<NotificationBell \/>/g) ?? []).length, 2, "desktop and mobile headers both get it");
});

test("the panel only ever reads: no insert, update or delete on either table", () => {
  assert.ok(!/\.insert\(/.test(BELL), "the log is insert-only for definer functions — the browser never writes");
  assert.ok(!/\.update\(/.test(BELL) && !/\.upsert\(/.test(BELL), "rule editing stays on the mobile settings surface");
  assert.ok(!/\.delete\(/.test(BELL), "history is never deletable from the panel");
  assert.match(BELL, /from\("nextvo_notification_log"\)/, "reads the log");
  assert.match(BELL, /from\("nextvo_notification_rules"\)/, "reads the rules");
});

test("the panel runs on the browser client, so RLS is the gate", () => {
  assert.match(BELL, /getSupabaseBrowserClient\(\)/, "browser session, not a service key");
  assert.ok(!/service_role|SERVICE_ROLE/.test(BELL), "no service-role reference anywhere in the panel");
});

test("every status the panel can show exists in the migration's check constraint", () => {
  const constraint = MIGRATION.match(/check \(status in \(([\s\S]*?)\)\)/);
  assert.ok(constraint, "the migration must widen the status check");
  const allowed = new Set((constraint[1].match(/'[^']+'/g) ?? []).map((value) => value.slice(1, -1)));
  const labels = BELL.match(/STATUS_LABELS[\s\S]*?\};/)?.[0] ?? "";
  const shown = labels.match(/(?:sent|failed|skipped[a-z_]*|disabled):/g) ?? [];
  assert.ok(shown.length >= 8, "the panel maps every status");
  for (const key of shown) {
    const status = key.replace(":", "");
    assert.ok(allowed.has(status), `status "${status}" must be allowed by the migration`);
  }
});

test("an empty log says what will appear rather than looking broken", () => {
  assert.match(BELL, /Nothing has been recorded yet/, "honest empty state");
  assert.match(BELL, /after their first run/, "the owner learns when rows will show up");
});

test("a failed read is reported, not swallowed", () => {
  assert.match(BELL, /Notification history could not be loaded/, "load failures surface");
  assert.match(BELL, /role="alert"/, "the error is announced");
});

test("suppression reasons are shown in the owner's words", () => {
  for (const [key, label] of [
    ["skipped_quiet", "Quiet hours"],
    ["skipped_dedup", "Duplicate"],
    ["skipped_rate", "Rate limited"],
    ["skipped_day_cap", "Daily cap"],
  ] as const) {
    assert.ok(BELL.includes(`${key}`), `${key} is mapped`);
    assert.ok(BELL.includes(`"${label}"`), `${key} reads as "${label}"`);
  }
});

test("the panel states it is read-only history", () => {
  assert.match(BELL, /Read-only history/, "the owner is told where editing lives");
  assert.match(BELL, /app&apos;s settings|app's settings/, "rule editing points at the mobile settings surface");
});
