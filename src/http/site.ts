/**
 * The site: files under `site.dir`, served at the root of the node when the
 * setting is present. Contract: `docs/SITES.md`, 2.3 (resolving a path to a
 * site file, the 404 page, the headers) and 2.17 (the
 * `Content-Security-Policy` of HTML responses).
 *
 * The node never follows a symbolic link out of the site directory: every
 * candidate file is resolved to its real path, which must lie inside the real
 * path of the directory. Links that stay inside are followed.
 * @module
 */
import { serveFile } from "@std/http/file-server";
import { extname, join, SEPARATOR } from "@std/path";
import { contentType } from "@std/media-types";
import { errorResponse, withHeaders } from "./respond.ts";

/** What the site is served with: its directory and the HTML policy. */
export interface SiteOptions {
  /** The site directory, `site.dir`. */
  dir: string;
  /** `Content-Security-Policy` for HTML responses; `null` sends none. */
  csp: string | null;
}

/** The outcome of resolving a URL path: a file, a redirect, or nothing. */
type Resolution =
  | { kind: "file"; path: string }
  | { kind: "redirect"; location: string }
  | { kind: "missing" };

/**
 * Answer a `GET` or `HEAD` request with a site file. Other methods are a 404.
 * Range requests, conditional requests and `HEAD` are handled as by
 * `serveFile` of `@std/http`.
 */
export async function serveSite(
  request: Request,
  options: SiteOptions,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(404, "not found");
  }
  const url = new URL(request.url);
  const resolution = await resolveSitePath(url.pathname, options.dir);
  if (resolution.kind === "redirect") {
    return new Response(null, {
      status: 308,
      headers: {
        Location: resolution.location + url.search,
        "Cache-Control": "no-cache",
      },
    });
  }
  if (resolution.kind === "file") {
    return siteHeaders(await serveFile(request, resolution.path), options);
  }
  return await notFound(request, options);
}

/**
 * Resolve a URL path to a site file, following the five steps of
 * `docs/SITES.md`, 2.3:
 *
 * 1. An unsafe path (a `..` segment, a backslash or NUL once decoded, a
 *    segment starting with `.` other than a first `.well-known`) is missing.
 * 2. A path ending in `/` names its `index.html`.
 * 3. Otherwise a path naming a file is that file.
 * 4. Otherwise an extensionless path whose `/index.html` is a file is
 *    redirected to the path with a trailing slash.
 * 5. Otherwise it is missing.
 *
 * @param pathname The path of the request URL, still percent-encoded.
 * @param dir The site directory.
 */
export async function resolveSitePath(
  pathname: string,
  dir: string,
): Promise<Resolution> {
  const segments = safeSegments(pathname);
  if (segments === undefined) return { kind: "missing" };
  const root = await realDirectory(dir);
  if (root === undefined) return { kind: "missing" };

  const last = segments[segments.length - 1];
  if (pathname.endsWith("/")) {
    const index = await containedFile(root, [...segments, "index.html"]);
    return index === undefined
      ? { kind: "missing" }
      : { kind: "file", path: index };
  }
  const file = await containedFile(root, segments);
  if (file !== undefined) return { kind: "file", path: file };
  if (last !== undefined && extname(last) === "") {
    const index = await containedFile(root, [...segments, "index.html"]);
    if (index !== undefined) {
      // A single leading slash: `//blog/` would be a protocol-relative URL
      // leading to the host `blog`.
      return {
        kind: "redirect",
        location: "/" + pathname.replace(/^\/+/, "") + "/",
      };
    }
  }
  return { kind: "missing" };
}

/**
 * The decoded, non-empty segments of a URL path, or undefined when the path
 * is unsafe (step 1).
 */
function safeSegments(pathname: string): string[] | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const segments = decoded.split("/").filter((segment) => segment !== "");
  for (const [i, segment] of segments.entries()) {
    if (segment === "..") return undefined;
    if (segment.startsWith(".") && !(i === 0 && segment === ".well-known")) {
      return undefined;
    }
  }
  return segments;
}

/** The real path of the site directory, or undefined if it is not one. */
async function realDirectory(dir: string): Promise<string | undefined> {
  try {
    const real = await Deno.realPath(dir);
    return (await Deno.stat(real)).isDirectory ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The real path of the file named by `segments` below `root`, if it is a
 * regular file whose real path lies inside `root`. A symbolic link leading
 * out of the site directory is treated as missing.
 */
async function containedFile(
  root: string,
  segments: readonly string[],
): Promise<string | undefined> {
  let real: string;
  try {
    real = await Deno.realPath(join(root, ...segments));
  } catch {
    return undefined;
  }
  const prefix = root.endsWith(SEPARATOR) ? root : root + SEPARATOR;
  if (!real.startsWith(prefix)) return undefined;
  try {
    return (await Deno.stat(real)).isFile ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The not-found answer: status 404 with the body of the site's `/404.html`
 * if there is one, else the node's plain JSON 404.
 */
async function notFound(
  request: Request,
  options: SiteOptions,
): Promise<Response> {
  const root = await realDirectory(options.dir);
  const page = root === undefined
    ? undefined
    : await containedFile(root, ["404.html"]);
  if (page === undefined) return errorResponse(404, "not found");
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await Deno.readFile(page);
  } catch {
    return errorResponse(404, "not found");
  }
  const response = new Response(request.method === "HEAD" ? null : body, {
    status: 404,
    headers: {
      "Content-Type": contentType(".html") ?? "text/html; charset=UTF-8",
      "Content-Length": String(body.byteLength),
    },
  });
  return siteHeaders(response, options);
}

/**
 * The headers of every site response: `Cache-Control: no-cache`, and on HTML
 * the configured `Content-Security-Policy` (`docs/SITES.md`, 2.17). "HTML"
 * covers every document type a browser renders with scripts on the node's
 * origin: `text/html`, XHTML, SVG and other XML documents.
 */
function siteHeaders(response: Response, options: SiteOptions): Response {
  const headers: Record<string, string> = { "Cache-Control": "no-cache" };
  if (
    options.csp !== null &&
    isScriptableDocument(response.headers.get("content-type"))
  ) {
    headers["Content-Security-Policy"] = options.csp;
  }
  return withHeaders(response, headers);
}

/**
 * Whether a media type is a document that can run scripts when opened
 * directly: `text/html`, `text/xml`, `application/xml`, and any `+xml` type
 * (`application/xhtml+xml`, `image/svg+xml`, ...).
 */
function isScriptableDocument(contentType: string | null): boolean {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  return type === "text/html" || type === "text/xml" ||
    type === "application/xml" || type.endsWith("+xml");
}
