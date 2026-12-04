/**
 * Serves `web/dist` with single-page-app fallback so the client can be looked
 * at without the backend. `/api/*` and `/sparql` answer 503. Port: `PORT`
 * (default 4173).
 *
 * `BASE=/app/` serves the client under `/app/`, as the node does next to a
 * site (docs/SITES.md, 2.3): the prefix is removed from the path and
 * `<base href="/">` in `index.html` becomes `<base href="/app/">`.
 *
 * @module
 */
import { serveDir } from "@std/http/file-server";
import { dirname, fromFileUrl, join } from "@std/path";

const dist = join(dirname(fromFileUrl(import.meta.url)), "..", "web", "dist");
const port = Number(Deno.env.get("PORT") ?? 4173);
const rawBase = Deno.env.get("BASE") ?? "/";
const base = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;

Deno.serve({ port, hostname: "127.0.0.1" }, async (request) => {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname.startsWith("/api/") || pathname === "/sparql") {
    return Response.json({ error: "no backend in preview" }, { status: 503 });
  }
  if (base !== "/") {
    if (pathname === base.slice(0, -1)) {
      return Response.redirect(new URL(base + url.search, url), 308);
    }
    if (!pathname.startsWith(base)) {
      return new Response("Not in the preview of the client", { status: 404 });
    }
  }
  const inner = "/" + pathname.slice(base.length);
  const file = new Request(new URL(inner + url.search, url), request);
  const response = await serveDir(file, { fsRoot: dist, quiet: true });
  const isIndex = response.status === 404 || inner === "/" ||
    inner === "/index.html";
  if (!isIndex) return response;
  const html = await Deno.readTextFile(join(dist, "index.html"));
  return new Response(html.replace('<base href="/"', `<base href="${base}"`), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
});
