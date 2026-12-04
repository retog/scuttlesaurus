/**
 * The path the web client is served under, and the conversion between
 * in-app paths and browser paths.
 *
 * Without a site the client is at `/`; with a site (`SITE_DIR`) it is at
 * `/app/`, and the node rewrites `<base href="/">` in `index.html` to
 * `<base href="/app/">`. The client reads its base from that element (through
 * `document.baseURI`), so the same bundle works under both.
 *
 * In-app paths are what the route table (`ROUTES` in `router.tsx`) and every
 * view use: they start with `/` and know nothing of the base, e.g. `/reads`.
 * Browser paths are what the address bar shows, e.g. `/app/reads`. The API,
 * `/sparql`, Blossom and the relay are not part of the client and keep their
 * absolute paths at the origin.
 *
 * Contract: docs/SITES.md, 2.3 (the web client under `/app/`).
 *
 * @module
 */

/**
 * Normalize a base path: it starts and ends with `/` (`"/"`, `"/app/"`).
 * Anything that is not a path gives `/`.
 */
export function normalizeBase(base: string): string {
  if (!base.startsWith("/")) return "/";
  return base.endsWith("/") ? base : `${base}/`;
}

/**
 * The base path of the page: the path of `document.baseURI`, which is the
 * `<base href>` of `index.html`. `/` outside a browser.
 */
export function detectBase(): string {
  try {
    const uri = globalThis.document?.baseURI;
    return uri ? normalizeBase(new URL(uri).pathname) : "/";
  } catch {
    return "/";
  }
}

/**
 * The browser path of an in-app path: `withBase("/app/", "/reads")` is
 * `/app/reads`, `withBase("/app/", "/")` is `/app/`. Query and hash are kept.
 * A path that does not start with `/` is returned unchanged.
 */
export function withBase(base: string, path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) return path;
  const root = normalizeBase(base);
  return root === "/" ? path : root + path.slice(1);
}

/**
 * The in-app path of a browser path, or `null` when it is outside the base.
 * `stripBase("/app/", "/app/reads")` is `/reads`; `/app/` and `/app` are `/`.
 */
export function stripBase(base: string, pathname: string): string | null {
  const root = normalizeBase(base);
  if (root === "/") return pathname.startsWith("/") ? pathname : null;
  if (pathname === root.slice(0, -1)) return "/";
  if (!pathname.startsWith(root)) return null;
  return "/" + pathname.slice(root.length);
}

/** The base path of this page, read once at start. */
export const BASE: string = detectBase();

/** {@link withBase} with the base of this page. */
export function appHref(path: string): string {
  return withBase(BASE, path);
}
