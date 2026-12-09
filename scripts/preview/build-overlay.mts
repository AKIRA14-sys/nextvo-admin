/**
 * Builds the real IncomingCallHost into a standalone HTML file.
 *
 * Two versions are produced:
 *
 *   1. `incoming-call-overlay.html` — the component with a mocked fetch, so it renders
 *      exactly as the admin would see it, with no server and no Supabase.
 *   2. `incoming-call-overlay.live.html` — the same markup, driven by jsdom below, used by
 *      the test suite to assert on the DOM.
 *
 * The component itself is imported, not copied. A hand-written mock-up would prove nothing
 * about the code that actually ships.
 */
import { build } from "esbuild";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const outDir = join(root, "scripts", "preview", "out");
mkdirSync(outDir, { recursive: true });

const result = await build({
  entryPoints: [join(root, "scripts", "preview", "entry.tsx")],
  bundle: true,
  write: false,
  // CJS, not IIFE: the bundle is required in-process so React sees the same document
  // object that jsdom created. An IIFE evaluated in another realm made createRoot bail
  // silently, with no error to read.
  format: "cjs",
  platform: "browser",
  target: "es2020",
  jsx: "automatic",
  loader: { ".tsx": "tsx", ".ts": "ts" },
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "@": join(root, "src") },
  logLevel: "silent",
});

const js = result.outputFiles[0].text;
console.log(`bundle: ${(js.length / 1024).toFixed(0)} kB`);
writeFileSync(join(outDir, "overlay.bundle.js"), js);
