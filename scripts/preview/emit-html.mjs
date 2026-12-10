/**
 * Emits a self-contained HTML file containing the rendered overlay.
 *
 * The markup inside is a real render of the real component (see render.mjs); the styles are
 * the same inline declarations the component uses, plus the ring keyframes from globals.css.
 * This is a preview artifact for looking at the screen, not a second implementation.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = join(process.cwd(), "scripts", "preview", "out");
const rendered = readFileSync(join(out, "rendered-dom.html"), "utf8");

// Lift the ring keyframes out of the real stylesheet so the preview animates identically.
const globals = readFileSync(join(process.cwd(), "src", "app", "globals.css"), "utf8");
const keyframes = globals.slice(globals.indexOf("@keyframes nextvo-ring"));
const ringBlock = keyframes.slice(0, keyframes.indexOf("@media"));

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>ZENITSU — incoming call (preview)</title>
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        background: #0a0e17;
        color: #e7ecf5;
        font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      }
      .eyebrow {
        font-size: 11px;
        letter-spacing: 3px;
        text-transform: uppercase;
        opacity: 0.7;
        font-weight: 600;
      }
      button { font: inherit; }
      ${ringBlock}
    </style>
  </head>
  <body>
    <!-- Rendered from src/components/IncomingCallHost.tsx by scripts/preview/render.mjs.
         Every element below came out of the real component. -->
${rendered}
  </body>
</html>
`;

writeFileSync(join(out, "incoming-call-overlay.html"), html);
console.log("wrote incoming-call-overlay.html:", (html.length / 1024).toFixed(1), "kB");
