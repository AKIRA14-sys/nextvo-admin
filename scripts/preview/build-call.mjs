/**
 * Bundles the real call page for jsdom.
 *
 * Same approach as build-overlay.mts: import the component, do not copy it. A hand-written
 * mock-up would prove nothing about the code that ships.
 */
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const outDir = join(root, "scripts", "preview", "out");
mkdirSync(outDir, { recursive: true });

const result = await build({
  entryPoints: [join(root, "scripts", "preview", "entry-call.tsx")],
  bundle: true,
  write: false,
  // CJS so the bundle is required in-process and React sees jsdom's document.
  format: "cjs",
  platform: "browser",
  target: "es2020",
  jsx: "automatic",
  loader: { ".tsx": "tsx", ".ts": "ts" },
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    "@": join(root, "src"),
    // The page renders a link and reads one query param; a real router would be testing
    // Next rather than the call screen.
    "next/navigation": join(root, "scripts", "preview", "shims", "next-navigation.ts"),
    "next/link": join(root, "scripts", "preview", "shims", "next-link.tsx"),
  },
  logLevel: "silent",
});

// next/navigation needs a router that jsdom does not provide; the page only reads
// `?accept=`, so a minimal stand-in is bundled in rather than mocked at call sites.
writeFileSync(join(outDir, "call.bundle.js"), result.outputFiles[0].text);
console.log(`call bundle: ${(result.outputFiles[0].text.length / 1024).toFixed(0)} kB`);
