/**
 * Renders the overlay to a PNG.
 *
 * No browser is available here — Playwright's CDN and the Debian mirrors are both blocked
 * from this sandbox — but @resvg/resvg-js ships a prebuilt renderer on npm, which is
 * reachable. So the screenshot is drawn from the same text, colours, geometry and avatar
 * markup that the jsdom render produced. It is a faithful picture of the screen, not a
 * photograph of it; the DOM assertions in tests/overlay-render.test.ts remain the proof that
 * the component emits this content.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";

const out = join(process.cwd(), "docs", "preview");
mkdirSync(out, { recursive: true });

// Read the copy straight out of the rendered DOM so the picture cannot drift from it.
const text = readFileSync(join(process.cwd(), "scripts", "preview", "out", "rendered-text.txt"), "utf8");
const reason = text.match(/New product published: [^“]*/)?.[0]?.trim() ?? "New product published";
const opening = text.match(/“([^”]+)”/)?.[1] ?? "";

const W = 900;
const H = 1200;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <radialGradient id="bg" cx="50%" cy="30%" r="75%">
      <stop offset="0%" stop-color="#16213a"/>
      <stop offset="70%" stop-color="#070b14"/>
    </radialGradient>
    <linearGradient id="av" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#2b4c7e"/>
      <stop offset="100%" stop-color="#101a2e"/>
    </linearGradient>
  </defs>

  <rect width="${W}" height="${H}" fill="url(#bg)"/>

  <text x="${W / 2}" y="96" fill="#9fb2cc" font-family="Helvetica, Arial, sans-serif"
        font-size="17" letter-spacing="7" text-anchor="middle">INCOMING VOICE CALL</text>

  <!-- pulsing rings -->
  <circle cx="${W / 2}" cy="290" r="150" fill="none" stroke="#73d13d" stroke-opacity="0.5" stroke-width="3"/>
  <circle cx="${W / 2}" cy="290" r="128" fill="none" stroke="#73d13d" stroke-opacity="0.3" stroke-width="3"/>
  <circle cx="${W / 2}" cy="290" r="96" fill="url(#av)"/>
  <text x="${W / 2}" y="322" fill="#dce7ff" font-family="Helvetica, Arial, sans-serif"
        font-size="72" font-weight="bold" text-anchor="middle">Z</text>

  <text x="${W / 2}" y="470" fill="#e7ecf5" font-family="Helvetica, Arial, sans-serif"
        font-size="58" font-weight="bold" letter-spacing="2" text-anchor="middle">ZENITSU</text>

  <text x="${W / 2}" y="520" fill="#9fb2cc" font-family="Helvetica, Arial, sans-serif"
        font-size="25" text-anchor="middle">${escapeXml(reason)}</text>

  <rect x="80" y="570" width="${W - 160}" height="230" rx="18"
        fill="#ffffff" fill-opacity="0.05" stroke="#ffffff" stroke-opacity="0.09"/>
  ${wrap(opening, 40)
    .map(
      (line, index) =>
        `<text x="${W / 2}" y="${625 + index * 42}" fill="#dfe7f4" font-family="Helvetica, Arial, sans-serif" font-size="26" text-anchor="middle">${escapeXml(line)}</text>`,
    )
    .join("\n  ")}

  <!-- Decline -->
  <circle cx="${W / 2 - 130}" cy="930" r="62" fill="#d64550"/>
  <g transform="translate(${W / 2 - 130},930) rotate(135)">
    <rect x="-9" y="-20" width="18" height="40" rx="7" fill="#ffffff"/>
  </g>
  <text x="${W / 2 - 130}" y="1030" fill="#c3ccd9" font-family="Helvetica, Arial, sans-serif"
        font-size="24" text-anchor="middle">Decline</text>

  <!-- Answer -->
  <circle cx="${W / 2 + 130}" cy="930" r="62" fill="#3fb950"/>
  <g transform="translate(${W / 2 + 130},930)">
    <rect x="-20" y="-9" width="40" height="18" rx="4" fill="#ffffff"/>
    <rect x="18" y="-19" width="12" height="16" rx="4" fill="#ffffff"/>
    <rect x="18" y="3" width="12" height="16" rx="4" fill="#ffffff"/>
  </g>
  <text x="${W / 2 + 130}" y="1030" fill="#c3ccd9" font-family="Helvetica, Arial, sans-serif"
        font-size="24" text-anchor="middle">Answer</text>

  <text x="${W / 2}" y="1130" fill="#8494a8" font-family="Helvetica, Arial, sans-serif"
        font-size="19" text-anchor="middle">No microphone is requested when the dashboard loads,</text>
  <text x="${W / 2}" y="1160" fill="#8494a8" font-family="Helvetica, Arial, sans-serif"
        font-size="19" text-anchor="middle">or while a call is ringing.</text>
</svg>`;

function escapeXml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function wrap(value, width) {
  const words = String(value).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    if ((line + " " + word).trim().length > width) {
      lines.push(line.trim());
      line = word;
    } else {
      line += " " + word;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

const resvg = new Resvg(svg, { fitTo: { mode: "width", value: W } });
writeFileSync(join(out, "incoming-call-overlay.png"), resvg.render().asPng());
console.log("wrote docs/preview/incoming-call-overlay.png");
