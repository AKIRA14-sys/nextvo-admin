/**
 * The crawler's HTTP layer: pacing, robots.txt, and one safe fetch.
 *
 * This is the part of the system that decides *whether* a request may happen at all.
 * The rules, in order, before any byte leaves the process:
 *
 * 1. **robots.txt is checked first** and honoured. A disallowed path is a refusal that
 *    is logged as such — never a path that is fetched anyway.
 * 2. **Pacing.** At least `MIN_INTERVAL_MS` between requests to the same host, so a
 *    tool loop cannot turn into a burst. The wait happens before the request, not after.
 * 3. **One safe transport.** Retrieval goes through `fetchPublicResource`, the same
 *    DNS-pinned, redirect-validating, size-bounded fetch the product importer uses. A
 *    second transport would be a second set of guarantees to keep honest.
 * 4. **Refusals are typed.** 403 and 429 surface as `CrawlerRefusal` with a reason the
 *    caller must record; they are not retried, and no control is bypassed.
 */

import { fetchPublicResource } from "@/lib/server/safe-remote-fetch";
import { ImportDiagnosticError } from "@/lib/server/import-diagnostics";
import type { AdapterContext } from "./types";

/**
 * Identifies the crawler. Deliberately descriptive: a source should be able to see who
 * is asking, and `robots.txt` matching depends on a stable token.
 */
export const CRAWLER_USER_AGENT = "NEXTVO-Supplier-Discovery/1.0 (+supplier research; contact the store owner)";

/** Token robots rules are matched against (case-insensitive substring). */
export const CRAWLER_ROBOTS_TOKEN = "nextvo-supplier-discovery";

/** Minimum gap between two requests to the same host. */
export const MIN_INTERVAL_MS = 1200;

/** robots.txt is re-read at most this often per host. */
export const ROBOTS_TTL_MS = 6 * 60 * 60 * 1000;

export type CrawlerRefusalReason = "robots_disallowed" | "not_permitted" | "rate_limited" | "blocked" | "unavailable";

/** A request the access rules said not to make, or one the source refused. */
export class CrawlerRefusal extends Error {
  readonly reason: CrawlerRefusalReason;
  constructor(reason: CrawlerRefusalReason, message: string) {
    super(message);
    this.name = "CrawlerRefusal";
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// -------------------------------------------------------------------------------------
// robots.txt
// -------------------------------------------------------------------------------------

export type RobotsRule = { path: string; allow: boolean };
export type RobotsGroup = { agents: string[]; rules: RobotsRule[] };
export type RobotsRules = { groups: RobotsGroup[]; fetchedAt: number | null };

/** Parses the subset of robots.txt that matters: groups, Allow and Disallow. */
export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let sawAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "user-agent") {
      // A new agent line after rules starts a new group; consecutive agent lines share one.
      if (!current || sawAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
        sawAgent = false;
      }
      current.agents.push(value.toLowerCase());
    } else if (field === "disallow" || field === "allow") {
      if (!current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      sawAgent = true;
      // An empty Disallow means "allow everything"; recording it as a rule would
      // invert the meaning, so it is skipped.
      if (value === "" && field === "disallow") continue;
      current.rules.push({ path: value || "/", allow: field === "allow" });
    }
  }
  return groups;
}

function groupApplies(group: RobotsGroup, userAgent: string): boolean {
  const ua = userAgent.toLowerCase();
  return group.agents.some(
    (agent) => agent === "*" || ua.includes(agent.replace(/^\*/, "")) || agent === CRAWLER_ROBOTS_TOKEN,
  );
}

/**
 * Longest-match wins; Allow wins ties, as the de-facto standard specifies.
 * Exported and pure so the rule can be tested without a network.
 */
export function isPathAllowed(path: string, groups: RobotsGroup[], userAgent: string): boolean {
  let best: RobotsRule | null = null;
  let bestLength = -1;
  for (const group of groups) {
    if (!groupApplies(group, userAgent)) continue;
    for (const rule of group.rules) {
      const prefix = rule.path.split("*")[0];
      const matches = rule.path.includes("*") ? path.startsWith(prefix) : path.startsWith(rule.path);
      if (!matches) continue;
      const length = rule.path.length;
      if (length > bestLength || (length === bestLength && rule.allow && best && !best.allow)) {
        best = rule;
        bestLength = length;
      }
    }
  }
  // No applicable rule means the standard's default: allowed.
  return best ? best.allow : true;
}

const robotsCache = new Map<string, RobotsRules>();

/** Test seam: forget cached robots files between cases. */
export function resetRobotsCache(): void {
  robotsCache.clear();
}

async function loadRobots(origin: string, ctx: AdapterContext): Promise<RobotsRules> {
  const cached = robotsCache.get(origin);
  const now = ctx.now?.() ?? Date.now();
  if (cached && now - (cached.fetchedAt ?? 0) < ROBOTS_TTL_MS) return cached;

  let groups: RobotsGroup[] = [];
  let fetchedAt: number | null = null;
  try {
    const response = await fetchPublicResource(
      new URL("/robots.txt", origin),
      {
        maxBytes: 128_000,
        timeoutMs: 8_000,
        maxRedirects: 1,
        accept: "text/plain, text/html",
        userAgent: CRAWLER_USER_AGENT,
      },
      undefined,
      ctx.fetchImpl as never,
    );
    groups = parseRobots(new TextDecoder("utf-8").decode(response.body));
    fetchedAt = now;
  } catch {
    // A missing or unreachable robots.txt does not forbid crawling — but the file is
    // re-read on the next run rather than cached as "no rules" forever.
    groups = [];
    fetchedAt = null;
  }

  const rules: RobotsRules = { groups, fetchedAt };
  if (fetchedAt !== null) robotsCache.set(origin, rules);
  return rules;
}

// -------------------------------------------------------------------------------------
// Pacing
// -------------------------------------------------------------------------------------

const lastRequestAt = new Map<string, number>();

/** Test seam so a suite does not really sleep. */
export function resetPacing(): void {
  lastRequestAt.clear();
}

async function pace(host: string, ctx: AdapterContext): Promise<void> {
  const clock = ctx.now ?? Date.now;
  const previous = lastRequestAt.get(host) ?? 0;
  const wait = MIN_INTERVAL_MS - (clock() - previous);
  if (wait > 0) {
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    await sleep(wait);
  }
  lastRequestAt.set(host, clock());
}

// -------------------------------------------------------------------------------------
// One page fetch
// -------------------------------------------------------------------------------------

export type PageFetch = { url: string; html: string };

function refusalFor(error: unknown): CrawlerRefusal | null {
  if (error instanceof ImportDiagnosticError) {
    switch (error.code) {
      case "http_403":
        return new CrawlerRefusal(
          "blocked",
          "The source returned HTTP 403. Automated access is restricted; nothing was bypassed.",
        );
      case "http_429":
        return new CrawlerRefusal("rate_limited", "The source returned HTTP 429 (rate-limited). Wait before retrying.");
      case "http_404":
        return new CrawlerRefusal("unavailable", "The source page was not found (HTTP 404).");
      case "connection_timeout":
      case "dns_timeout":
      case "dns_resolution_failure":
      case "connection_failure":
      case "tls_certificate_failure":
        return new CrawlerRefusal("unavailable", `The source could not be reached (${error.code}).`);
      case "blocked_destination":
      case "unsupported_protocol":
      case "redirect_validation_failure":
      case "redirect_limit":
        return new CrawlerRefusal("blocked", "The request was blocked by the safety rules for supplier fetches.");
      case "response_too_large":
      case "unsupported_page_format":
        return new CrawlerRefusal("unavailable", "The source returned a page this crawler cannot read.");
      default:
        return new CrawlerRefusal("unavailable", `The source request failed (${error.code}).`);
    }
  }
  return null;
}

/**
 * Fetches one page after robots and pacing have approved it.
 *
 * Throws `CrawlerRefusal` for anything that must not be retried. Everything else is
 * converted into the same typed refusal so a caller can never mistake a refusal for a
 * successful empty page.
 */
export async function fetchPage(url: URL | string, ctx: AdapterContext): Promise<PageFetch> {
  const target = typeof url === "string" ? new URL(url) : url;
  if (target.protocol !== "https:") {
    throw new CrawlerRefusal("blocked", "Only public HTTPS supplier pages are crawled.");
  }

  const robots = await loadRobots(target.origin, ctx);
  if (!isPathAllowed(target.pathname + target.search, robots.groups, CRAWLER_USER_AGENT)) {
    throw new CrawlerRefusal(
      "robots_disallowed",
      `robots.txt on ${target.host} disallows ${target.pathname}. The path was not requested.`,
    );
  }

  await pace(target.host, ctx);

  try {
    const fetched = await fetchPublicResource(
      target,
      {
        maxBytes: 2_500_000,
        timeoutMs: 12_000,
        maxRedirects: 2,
        accept: "text/html, application/xhtml+xml, text/plain",
        userAgent: CRAWLER_USER_AGENT,
      },
      undefined,
      ctx.fetchImpl as never,
    );
    const html = new TextDecoder("utf-8").decode(fetched.body);
    return { url: fetched.url.toString(), html };
  } catch (error) {
    const refusal = refusalFor(error);
    if (refusal) throw refusal;
    if (error instanceof Error && /supplier|verify|sign-in|captcha/i.test(error.message)) {
      throw new CrawlerRefusal(
        "blocked",
        "The source asked for verification or sign-in. No access control was bypassed.",
      );
    }
    throw new CrawlerRefusal("unavailable", "The source page could not be retrieved.");
  }
}
