/**
 * The route table of the web client and the matching of a URL against it,
 * without the browser state (`router.tsx` adds that). Patterns are in-app
 * paths: the base path the client is served under (`/` or `/app/`, see
 * `base_path.ts`) is removed before matching.
 *
 * Contract: docs/SITES.md, 2.3 (the routes under `/app/`).
 *
 * @module
 */
import { stripBase } from "./base_path.ts";

/** Names of all routes. */
export type RouteName =
  | "home"
  | "note"
  | "reads"
  | "article"
  | "write"
  | "profile"
  | "notifications"
  | "bookmarks"
  | "messages"
  | "search"
  | "network"
  | "settings"
  | "share"
  | "gallery"
  | "notFound";

/**
 * The route table. Patterns use `:name` for a parameter and `:name?` for an
 * optional one. The first match wins.
 */
export const ROUTES: readonly { name: RouteName; pattern: string }[] = [
  { name: "home", pattern: "/" },
  { name: "note", pattern: "/n/:id" },
  { name: "reads", pattern: "/reads" },
  { name: "article", pattern: "/a/:naddr" },
  { name: "write", pattern: "/write/:naddr?" },
  { name: "profile", pattern: "/p/:id" },
  { name: "notifications", pattern: "/notifications" },
  { name: "bookmarks", pattern: "/bookmarks" },
  { name: "messages", pattern: "/messages/:room?" },
  { name: "search", pattern: "/search" },
  { name: "network", pattern: "/network" },
  { name: "settings", pattern: "/settings" },
  { name: "share", pattern: "/share" },
  { name: "gallery", pattern: "/dev/gallery" },
];

/** The current location, resolved against the route table. */
export interface Route {
  name: RouteName;
  /** Decoded path parameters; optional ones that are absent are missing. */
  params: Record<string, string>;
  /**
   * The in-app path, without the base path (`/reads`, also under `/app/`).
   * Pass it to `navigate` or `Link` as it is.
   */
  pathname: string;
  /** Parsed query string, e.g. `route.value.query.get("q")`. */
  query: URLSearchParams;
  hash: string;
}

/** Match `pathname` against a pattern; returns params or `null`. */
export function matchPattern(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const want = pattern.split("/").filter(Boolean);
  const have = pathname.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const part = want[i];
    if (part.startsWith(":")) {
      const optional = part.endsWith("?");
      const key = part.slice(1, optional ? -1 : undefined);
      if (have[i] === undefined) {
        if (optional) continue;
        return null;
      }
      try {
        params[key] = decodeURIComponent(have[i]);
      } catch {
        params[key] = have[i];
      }
    } else if (part !== have[i]) {
      return null;
    }
  }
  return have.length > want.length ? null : params;
}

/**
 * Resolve a URL against the route table, with `base` removed from its path.
 * A path outside the base is `notFound`, with its full path as `pathname`.
 */
export function resolveRoute(url: URL, base: string): Route {
  const inApp = stripBase(base, url.pathname);
  const common = { query: url.searchParams, hash: url.hash };
  if (inApp === null) {
    return { name: "notFound", params: {}, pathname: url.pathname, ...common };
  }
  for (const { name, pattern } of ROUTES) {
    const params = matchPattern(pattern, inApp);
    if (params) return { name, params, pathname: inApp, ...common };
  }
  return { name: "notFound", params: {}, pathname: inApp, ...common };
}
