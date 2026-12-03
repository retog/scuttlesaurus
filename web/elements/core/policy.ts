/**
 * On-site or off-site, decided once when the library is loaded, and the
 * session policy that follows from it. Contract: `docs/SITES.md`, 2.1, 2.4
 * and 2.17.
 *
 * A page is on-site when its origin is the origin the library was loaded
 * from. On-site the library shares the web client's session; off-site it has
 * a session of its own (storage keys starting with `ss-`) that never holds a
 * secret key.
 *
 * This module MUST be the first import of `main.ts`: `session.ts` restores the
 * stored session when it is evaluated, and reads the policy then. ES modules
 * are evaluated in import order, and the bundler keeps that order.
 *
 * @module
 */
import { sessionPolicy } from "../../src/lib/session_policy.ts";

/** Whether a page of origin `pageOrigin` is on-site for a library at `libraryUrl`. */
export function isOnSite(
  pageOrigin: string | undefined,
  libraryUrl: string,
): boolean {
  if (!pageOrigin || pageOrigin === "null") return false;
  try {
    const origin = new URL(libraryUrl).origin;
    return origin !== "null" && origin === pageOrigin;
  } catch {
    return false;
  }
}

/** URL the library was loaded from (the bundle's own URL once bundled). */
export const LIBRARY_URL: string = import.meta.url;

/** Origin the library was loaded from, or `null` when it has none (a file). */
export const LIBRARY_ORIGIN: string | null = (() => {
  try {
    const origin = new URL(LIBRARY_URL).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
})();

/** Whether this page is on-site. */
export const ON_SITE: boolean = isOnSite(
  globalThis.location?.origin,
  LIBRARY_URL,
);

/** The session policy of the library off-site. */
export const OFF_SITE_POLICY = { prefix: "ss-", allowLocal: false } as const;

if (!ON_SITE) {
  sessionPolicy.prefix = OFF_SITE_POLICY.prefix;
  sessionPolicy.allowLocal = OFF_SITE_POLICY.allowLocal;
}
