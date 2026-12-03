/**
 * The routing function of the HTTP surface. It reads like the table in
 * `docs/ARCHITECTURE.md`, "HTTP surface": the first matching row answers the
 * request. Without a site the last row is the web client; with `site.dir` it
 * is replaced by the rows of `docs/SITES.md`, 2.3: the library, the web client
 * under `/app/`, and the site.
 * @module
 */
import type { Node } from "../types.ts";
import { type ApiContext, handleApi } from "./api.ts";
import { handleSparql } from "./sparql.ts";
import { nip05Response } from "./nip05.ts";
import { APP_SHARE_PATH, receiveShare, SHARE_PATH } from "./share.ts";
import { LIBRARY_PATHS, serveLibrary, serveWebClient } from "./static.ts";
import { serveSite } from "./site.ts";

/** What the router is built from: the node, the web directory and API state. */
export interface RouterContext {
  node: Node;
  webDir: string;
  api: ApiContext;
}

/** The path of the web client when the node serves a site. */
const APP_BASE = "/app/";

/**
 * Answer a request. Responses are not CORS-decorated here; see `mod.ts`. Errors
 * thrown by the handlers propagate to the caller.
 */
export async function route(
  request: Request,
  context: RouterContext,
): Promise<Response> {
  const { node } = context;
  const config = node.configManager.config;
  const url = new URL(request.url);
  const path = url.pathname;
  const reading = request.method === "GET";
  const readingOrHead = reading || request.method === "HEAD";
  const siteDir = config.site.dir;

  if (path === "/" && reading && isWebSocketUpgrade(request)) {
    return node.relay.handleUpgrade(request);
  }
  if (path === "/" && reading && wantsNostrJson(request)) {
    return node.relay.info(request);
  }
  if (path === "/sparql") return await handleSparql(node, request);
  if (path === "/api" || path.startsWith("/api/")) {
    return await handleApi(context.api, request, path);
  }
  if (path === "/.well-known/nostr.json" && readingOrHead) {
    return nip05Response(config, request);
  }
  // With a site, `/share` stays answered too: an app installed before the
  // site still posts there until its manifest is refreshed (SITES.md, 2.3).
  if (
    request.method === "POST" &&
    (path === SHARE_PATH || (siteDir !== undefined && path === APP_SHARE_PATH))
  ) {
    return await receiveShare(
      request,
      siteDir === undefined ? SHARE_PATH : APP_SHARE_PATH,
    );
  }
  const blossom = await node.blossom.handle(request);
  if (blossom !== null) return blossom;
  if (LIBRARY_PATHS.has(path) && readingOrHead) {
    return await serveLibrary(request, context.webDir);
  }
  if (siteDir === undefined) {
    return await serveWebClient(request, context.webDir);
  }

  // With a site: the web client under /app/, then the site's files.
  if (path === "/app" && readingOrHead) {
    return new Response(null, {
      status: 308,
      headers: { Location: APP_BASE + url.search },
    });
  }
  if (path.startsWith(APP_BASE)) {
    return await serveWebClient(request, context.webDir, APP_BASE);
  }
  return await serveSite(request, { dir: siteDir, csp: config.site.csp });
}

/** Whether the request asks to upgrade the connection to a WebSocket. */
function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** Whether the client asks for the NIP-11 relay information document. */
function wantsNostrJson(request: Request): boolean {
  return request.headers.get("accept")?.toLowerCase().includes(
    "application/nostr+json",
  ) ?? false;
}
