import { mountOverlay, clickButton, settle } from "./harness.mjs";

const { window, seen } = await mountOverlay();
clickButton(window, "Decline call");
await settle();

const dismissed = window.document.getElementById("root").innerHTML.length === 0;
console.log(`decline: posted=${JSON.stringify(seen)} dismissed=${dismissed}`);
process.exit(seen.includes("decline") && dismissed ? 0 : 1);
