/**
 * Click Answer and report what the overlay actually does.
 *
 * jsdom cannot follow a cross-document navigation, so `location.assign` cannot be
 * observed — it is an own, non-writable property of a non-configurable `window.location`,
 * and the navigation itself only reaches jsdom's "not implemented" stub. Rather than fake
 * a capture that proves nothing, this script reports the two things it can see for real:
 *
 *   posted  — every request body the component sent. Answer must post none: the call
 *             screen owns the transition, and a POST here is the double-answer bug.
 *   navigated — whether a navigation was attempted at all (the stub ran).
 *
 * `navigate.to` is therefore always null in jsdom; the source-level test asserts the
 * destination, and this asserts the behaviour that a browser would carry out.
 */
import { mountOverlay, clickButton, settle } from "./harness.mjs";

const { window, seen, navigate } = await mountOverlay();
clickButton(window, "Answer call");
await settle();

const navigated = navigate.attempted;
console.log(`answer: posted=${JSON.stringify(seen)} navigated=${navigated} target=${navigate.to}`);
process.exit(seen.length === 0 && navigated ? 0 : 1);
