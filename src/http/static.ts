/**
 * The web client: files from `web/dist/`, and `index.html` for the client's
 * own routes; and the element library with its stylesheet. Contract:
 * `docs/ARCHITECTURE.md`, "HTTP surface", and `docs/SITES.md`, 2.3.
 *
 * Without a site the client is served at `/`. With a site it is served at
 * `/app/`: the prefix is removed before a file is looked up, and the
 * `<base href="/">` of `index.html` is rewritten to `<base href="/app/">`, so
 * that the client's relative URLs resolve below `/app/`.
 * @module
 */
import { serveDir, serveFile } from "@std/http/file-server";
import { fromFileUrl, join } from "@std/path";
import { errorResponse, plainText, withHeaders } from "./respond.ts";

/** The built web client, `web/dist/` beside `src/`. */
export const DEFAULT_WEB_DIR = fromFileUrl(
  new URL("../../web/dist", import.meta.url),
);

/** The paths of the element library and its baseline stylesheet. */
export const LIBRARY_PATHS: ReadonlySet<string> = new Set([
  "/scuttlesaurus.js",
  "/scuttlesaurus.css",
]);

/**
 * The `<base>` element that `index.html` is built with, `<base href="/" />`
 * in `web/static/index.html`. Any whitespace, either quote and an optional
 * self-closing slash are accepted (SITES.md, 2.3).
 */
const BUILT_BASE = /<base\s+href=(["'])\/\1\s*\/?>/i;

/** The opening `<head>` tag, after which a missing `<base>` is inserted. */
const HEAD_START = /<head(\s[^>]*)?>/i;

/** The message for a node whose web client has not been built. */
const NOT_BUILT = "The web client has not been built. Run `deno task build`.";

/**
 * Serve a `GET` or `HEAD` request from the web directory. A path that is not a
 * file is answered with `index.html` when the client accepts HTML, so that the
 * client can route it; otherwise it is a 404. Files are never cached, because
 * the build does not fingerprint their names.
 *
 * @param webDir The directory with the built client.
 * @param base The path the client is served at: `/`, or `/app/` with a site.
 *   The request's path starts with it, or equals it without the final slash.
 */
export async function serveWebClient(
  request: Request,
  webDir: string,
  base = "/",
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(404, "not found");
  }
  const url = new URL(request.url);
  const pathname = url.pathname.slice(base.length - 1) || "/";

  // index.html itself always goes through the rewriting below.
  if (
    !pathname.endsWith("/") && pathname !== "/index.html" &&
    isSafePath(pathname)
  ) {
    const inner = new URL(url);
    inner.pathname = pathname;
    const file = await serveDir(new Request(inner, request), {
      fsRoot: webDir,
      quiet: true,
      showDirListing: false,
      showIndex: false,
    });
    if (file.status !== 404) return noCache(rebaseRedirect(file, url, base));
    await file.body?.cancel();
  }

  if (
    pathname !== "/index.html" &&
    (looksLikeFile(pathname) || !acceptsHtml(request))
  ) {
    return errorResponse(404, "not found");
  }
  const index = join(webDir, "index.html");
  if (!(await isFile(index))) return plainText(503, NOT_BUILT);
  if (base === "/") return noCache(await serveFile(request, index));
  return await rebasedIndex(request, index, base);
}

/**
 * A redirect of `serveDir` (a directory without its trailing slash) points at
 * the path without the client's base, since the prefix was removed before the
 * lookup. Put the base back in front of a same-origin `Location`; any other
 * response is returned as it is.
 */
function rebaseRedirect(response: Response, url: URL, base: string): Response {
  const location = response.headers.get("location");
  if (base === "/" || location === null) return response;
  if (response.status < 300 || response.status >= 400) return response;
  const target = new URL(location, url);
  if (target.origin !== url.origin) return response;
  const path = base.slice(0, -1) + target.pathname;
  return withHeaders(response, { Location: path + target.search });
}

/**
 * Serve `/scuttlesaurus.js` or `/scuttlesaurus.css` from the root of the web
 * directory, with or without a site. A missing file is a 404.
 */
export async function serveLibrary(
  request: Request,
  webDir: string,
): Promise<Response> {
  const name = new URL(request.url).pathname.slice(1);
  const path = join(webDir, name);
  if (!(await isFile(path))) return errorResponse(404, "not found");
  return noCache(await serveFile(request, path));
}

/**
 * The text of `index.html` with its `<base href="/">` (in any of its written
 * forms) replaced by `<base href="BASE">`, so that the client's relative URLs
 * resolve below BASE (SITES.md, 2.3). A page without that element gets one
 * right after `<head>`, so that a change of the template cannot leave the
 * client resolving its files at the root, where the site answers.
 */
export function rebaseIndexHtml(html: string, base: string): string {
  const element = `<base href="${base}">`;
  if (BUILT_BASE.test(html)) return html.replace(BUILT_BASE, element);
  const head = HEAD_START.exec(html);
  if (head === null) return element + html;
  const end = head.index + head[0].length;
  return html.slice(0, end) + element + html.slice(end);
}

/**
 * `index.html` with its `<base href="/">` replaced by `<base href="BASE">`.
 * The body differs from the file, so it is sent whole, without validators.
 */
async function rebasedIndex(
  request: Request,
  index: string,
  base: string,
): Promise<Response> {
  const html = rebaseIndexHtml(await Deno.readTextFile(index), base);
  const body = new TextEncoder().encode(html);
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "Content-Length": String(body.byteLength),
      "Cache-Control": "no-cache",
    },
  });
}

/**
 * Whether a URL path can name a file inside the web directory: it has no `..`
 * segment, no backslash and no NUL once decoded.
 */
function isSafePath(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return false;
  return !decoded.split("/").includes("..");
}

/**
 * Whether the request accepts an HTML document. Clients that state no
 * preference (no `Accept` header, or a wildcard) do.
 */
function acceptsHtml(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase();
  return accept === undefined || accept.includes("text/html") ||
    accept.includes("*/*");
}

/**
 * Whether the last path segment has a file extension. Such a path names an
 * asset, never a route of the web client, so a missing one is a 404.
 */
function looksLikeFile(pathname: string): boolean {
  return /\.[A-Za-z0-9]+$/.test(pathname.slice(pathname.lastIndexOf("/") + 1));
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/** A copy of a static response that the browser must revalidate. */
function noCache(response: Response): Response {
  return withHeaders(response, { "Cache-Control": "no-cache" });
}
