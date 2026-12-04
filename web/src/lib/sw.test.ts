/// <reference lib="deno.ns" />
/**
 * Tests of the service worker, `web/static/sw.js`. The worker is a classic
 * script; it is run here with a fake `self`, `caches` and `fetch`.
 */
import { assertEquals } from "@std/assert";

const ORIGIN = "https://n.example";
const SOURCE = await Deno.readTextFile(
  new URL("../../static/sw.js", import.meta.url),
);

type Listener = (event: unknown) => void;

/** A worker registered with `scope`, and what it put into the shell cache. */
function worker(scope: string, page: string) {
  const listeners = new Map<string, Listener>();
  const kept: string[] = [];
  const self = {
    registration: { scope: ORIGIN + scope },
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: Listener) =>
      listeners.set(type, listener),
  };
  const caches = {
    open: () => Promise.resolve({ put: (key: string) => kept.push(key) }),
    match: () => Promise.resolve(undefined),
  };
  const fetch = () =>
    Promise.resolve(
      new Response(page, { headers: { "content-type": "text/html" } }),
    );
  new Function("self", "caches", "fetch", SOURCE)(self, caches, fetch);

  /** Navigate to `path`; resolves once the worker has answered. */
  async function navigate(path: string): Promise<void> {
    let answer: Promise<Response> | undefined;
    listeners.get("fetch")!({
      request: {
        url: ORIGIN + path,
        method: "GET",
        mode: "navigate",
        headers: new Headers(),
      },
      respondWith: (response: Promise<Response>) => {
        answer = response;
      },
    });
    await (await answer)?.body?.cancel();
  }
  return { kept, navigate };
}

Deno.test("navigations to client routes keep the app shell", async () => {
  for (const scope of ["/", "/app/"]) {
    const { kept, navigate } = worker(scope, "<title>client</title>");
    for (const route of ["", "n/note1abc", "reads", "index.html"]) {
      await navigate(scope + route);
    }
    assertEquals(kept, Array(4).fill(`${scope}index.html`), scope);
  }
});

Deno.test("an HTML blob or another HTML page is not kept as the app shell", async () => {
  const { kept, navigate } = worker("/", "<script>evil()</script>");
  const hash = "ab".repeat(32);
  for (
    const path of [
      `/${hash}`,
      `/${hash}.html`,
      "/page.html",
      "/api/status",
      "/.well-known/nostr.json",
    ]
  ) {
    await navigate(path);
  }
  assertEquals(kept, []);
});
