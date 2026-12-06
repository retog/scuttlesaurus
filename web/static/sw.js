/**
 * Service worker of the web client. It does three things:
 *
 * - keeps the app shell (index.html, the bundle, styles and icons) so the
 *   installed app opens without a network; the network always wins when it
 *   answers, because the build does not fingerprint file names,
 * - answers `POST <scope>share`, the share target of the manifest: the files
 *   of a share go to the `scuttlesaurus-share` cache, where the share view
 *   picks them up, and the browser is redirected to
 *   `<scope>share?title=…&text=…&url=…`,
 * - leaves everything else alone: the relay, the API, SPARQL and Blossom are
 *   never answered from a cache.
 *
 * The client is served at `/`, or at `/app/` when the node serves a site
 * (docs/SITES.md, 2.3). It is registered with its base path as scope, and
 * every path here is derived from that scope.
 */

// v3 drops shells of v2 that may hold an HTML blob instead of index.html.
const SHELL_CACHE = "scuttlesaurus-shell-v3";
const SHARE_CACHE = "scuttlesaurus-share";
/** The base path of the client: `/` or `/app/`. */
const SCOPE = new URL(self.registration.scope).pathname;
const INDEX = `${SCOPE}index.html`;

/** Files of the shell, relative to the scope. */
const SHELL_FILES = [
  "assets/app.js",
  "assets/tokens.css",
  "assets/base.css",
  "assets/layout.css",
  "assets/components.css",
  "assets/prose.css",
  "assets/views-notes.css",
  "assets/views-reads.css",
  "assets/views-node.css",
  "assets/views-profile.css",
  "assets/views-messages.css",
  "favicon.svg",
  "manifest.webmanifest",
  "icons/icon-192.png",
];

/** Paths of the shell, kept at install so the first offline start works. */
const SHELL = [INDEX, ...SHELL_FILES.map((file) => SCOPE + file)];

/**
 * Says that this worker is the web client's, so that the client can tell it
 * from a service worker of the site on the same origin (`lib/pwa.ts`).
 */
self.addEventListener("message", (event) => {
  if (event.data?.type !== "scuttlesaurus:who") return;
  event.ports[0]?.postMessage({ app: "scuttlesaurus-web-client" });
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {/* the shell fills in as it is fetched */})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("scuttlesaurus-shell-"))
            .filter((key) => key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        )
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.method === "POST" && url.pathname === `${SCOPE}share`) {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== "GET") return;
  if (request.headers.get("upgrade")) return;

  if (request.mode === "navigate") {
    event.respondWith(navigation(request));
  } else if (isShellFile(url.pathname)) {
    event.respondWith(networkFirst(request, url.pathname));
  }
});

/** Whether a path is a static file of the client (never data). */
function isShellFile(pathname) {
  if (!pathname.startsWith(SCOPE)) return false;
  const file = pathname.slice(SCOPE.length);
  return file.startsWith("assets/") || file.startsWith("icons/") ||
    file === "favicon.svg" || file === "manifest.webmanifest";
}

/** A Blossom blob at the root: a SHA-256 in hex, maybe with an extension. */
const BLOB_PATH = /^\/[0-9a-f]{64}(\.[A-Za-z0-9]+)?$/;

/** Paths of the node's own, never of the client. */
const NODE_PATHS = /^\/(api|sparql|\.well-known)(\/|$)/;

/**
 * Whether a navigation goes to a route of the client, which the node answers
 * with its index.html: a path below the scope whose last segment has no
 * extension (or is `index.html`), and that is neither a Blossom blob nor a
 * path of the node. Only such answers are kept as the app shell; an HTML blob
 * or any other HTML page of the origin is not.
 */
function isClientRoute(pathname) {
  if (!pathname.startsWith(SCOPE)) return false;
  if (BLOB_PATH.test(pathname) || NODE_PATHS.test(pathname)) return false;
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  return last === "index.html" || !/\.[A-Za-z0-9]+$/.test(last);
}

/**
 * A page load: from the network; the client's routes come back as index.html,
 * which is kept. Offline, the kept index.html lets the client route itself.
 */
async function navigation(request) {
  try {
    const response = await fetch(request);
    const type = response.headers.get("content-type") ?? "";
    if (
      response.ok && type.startsWith("text/html") &&
      isClientRoute(new URL(request.url).pathname)
    ) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(INDEX, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await caches.match(INDEX);
    if (cached) return cached;
    throw error;
  }
}

/** A shell file: from the network, else from the cache. */
async function networkFirst(request, key) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(key, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await caches.match(key);
    if (cached) return cached;
    throw error;
  }
}

/**
 * The share target: keep the shared files for the share view and redirect
 * there with the text fields in the query.
 */
async function receiveShare(request) {
  const target = new URLSearchParams();
  try {
    const form = await request.formData();
    for (const field of ["title", "text", "url"]) {
      const value = form.get(field);
      if (typeof value === "string" && value.trim() !== "") {
        target.set(field, value);
      }
    }
    const files = form.getAll("files").filter((f) =>
      typeof f !== "string" && f.size > 0
    );
    await caches.delete(SHARE_CACHE);
    if (files.length) {
      const cache = await caches.open(SHARE_CACHE);
      await Promise.all(files.map((file, i) =>
        cache.put(
          `${SCOPE}share-inbox/${i}`,
          new Response(file, {
            headers: {
              "content-type": file.type || "application/octet-stream",
              "x-file-name": encodeURIComponent(file.name || `shared-${i}`),
            },
          }),
        )
      ));
      target.set("files", String(files.length));
    }
  } catch {
    target.set("files", "dropped");
  }
  const redirect = new URL(`${SCOPE}share`, self.location.origin);
  redirect.search = target.toString();
  return Response.redirect(redirect.href, 303);
}
