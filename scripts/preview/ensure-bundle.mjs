/**
 * Makes sure `out/overlay.bundle.js` exists before a script requires it.
 *
 * `out/` is gitignored — it holds a 681 kB build product that would otherwise be committed
 * and reflowed by the formatter. That means a fresh clone has no bundle, and every script
 * that required it by path died with ENOENT. It passed locally only because the bundle
 * happened to be sitting there from a hand-run; CI, which starts from a clean checkout,
 * failed. The lesson is the same one as the cron: something worked in the one environment
 * where a precondition was already true.
 *
 * So the scripts ensure their own precondition instead of trusting the working tree.
 * `build-overlay.mts` is cheap (esbuild, a fraction of a second) and idempotent, and Node
 * runs the `.mts` entry directly.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const OUT = join(process.cwd(), "scripts", "preview", "out");
export const BUNDLE = join(OUT, "overlay.bundle.js");

export function ensureBundle() {
  if (existsSync(BUNDLE)) return BUNDLE;

  // Build in a child process rather than importing esbuild here: build-overlay.mts writes
  // the file as a side effect of being run, and keeping it a program means the same code
  // path is exercised by `npm run preview:build` and by these tests.
  execFileSync(process.execPath, [join(process.cwd(), "scripts", "preview", "build-overlay.mts")], {
    stdio: "pipe",
    encoding: "utf8",
    timeout: 120_000,
  });

  if (!existsSync(BUNDLE)) throw new Error(`expected ${BUNDLE} after building the overlay`);
  return BUNDLE;
}
