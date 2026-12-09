import { mountOverlay, clickButton, settle } from "./harness.mjs";

const { window, seen, navigate } = await mountOverlay();
clickButton(window, "Answer call");
await settle();

console.log(`answer: posted=${JSON.stringify(seen)} navigated=${navigate.to}`);
process.exit(seen.includes("answer") ? 0 : 1);
