import { readFileSync } from "node:fs";

// Single source of truth: package.json "engines.node" (for example ">=22.19.0").
// The previous version hardcoded "major === 22", which turned a documented minimum
// into an undocumented maximum and blocked Node 24 LTS builds.
const FALLBACK_MINIMUM = "22.19.0";

function minimumFromEngines() {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const match = /^>=\s*(\d+)\.(\d+)\.(\d+)/.exec(String(pkg?.engines?.node || ""));
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  } catch {
    return null;
  }
}

function compare(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

const minimum = minimumFromEngines() ?? FALLBACK_MINIMUM.split(".").map(Number);
const current = process.versions.node.split(".").map(Number);
const required = minimum.join(".");

if (compare(current, minimum) < 0) {
  console.error(
    `NEXTVO Admin requires Node.js ${required} or later; received ${process.version}. ` +
      "In Vercel, open Settings -> Build and Deployment -> Node.js Version and select a supported 22.x or newer line.",
  );
  process.exit(1);
}

console.log(`NEXTVO Admin build runtime: ${process.version} (minimum ${required})`);
