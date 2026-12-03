/**
 * Registers the service worker (`web/static/sw.js`), which makes the client
 * installable, opens it offline and receives shares.
 *
 * The worker is registered at `<base>sw.js` with the client's base path as
 * scope: `/` without a site, `/app/` next to a site (docs/SITES.md, 2.3).
 *
 * A worker of the client registered under another scope, such as one from
 * before a site was added, is unregistered, so that it cannot answer for
 * pages of the site. A site may have service workers of its own on the same
 * origin, so a worker is only unregistered when it is known to be the
 * client's (see {@link isStaleClientWorker}); a file name is not enough.
 *
 * @module
 */
import { appHref, BASE } from "./base_path.ts";

/** How long a worker may take to say whose it is. */
const ANSWER_MS = 1000;

/** What is known about another registration of this origin. */
export interface OtherWorker {
  /** The registration's scope URL. */
  scope: string;
  /** The URL of its script. */
  scriptUrl: string;
  /** Whether the worker answered that it is the web client's. */
  answeredAsClient: boolean;
  /** HTTP status of its script URL now (only asked for `/sw.js`). */
  scriptStatus?: number;
}

/**
 * Whether another registration is a worker of this client that no longer
 * belongs where it is registered, and may be unregistered.
 *
 * - A worker that says it is the client's (the current `sw.js` answers a
 *   `scuttlesaurus:who` message), under another scope than the client's.
 * - A worker from before that answer existed can only be the client's old
 *   root worker: script `<origin>/sw.js`. It is unregistered only when that
 *   script is gone (404), so that nothing of the site is behind it; a site
 *   that serves its own `/sw.js` keeps its worker.
 */
export function isStaleClientWorker(
  other: OtherWorker,
  origin: string,
  scope: string,
): boolean {
  if (other.scope === scope) return false;
  if (other.answeredAsClient) return true;
  return other.scriptUrl === `${origin}/sw.js` && other.scriptStatus === 404;
}

/** Register the service worker once the page has loaded. Never throws. */
export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || !globalThis.isSecureContext) return;
  const register = async () => {
    try {
      const scope = new URL(BASE, location.origin).href;
      await navigator.serviceWorker.register(appHref("/sw.js"), { scope });
      for (const other of await navigator.serviceWorker.getRegistrations()) {
        if (other.scope === scope) continue;
        const worker = other.active ?? other.waiting ?? other.installing;
        if (!worker) continue;
        const scriptUrl = worker.scriptURL;
        const answeredAsClient = await askWhose(worker);
        const scriptStatus = !answeredAsClient &&
            scriptUrl === `${location.origin}/sw.js`
          ? await statusOf(scriptUrl)
          : undefined;
        const facts = { scope: other.scope, scriptUrl, answeredAsClient };
        if (
          isStaleClientWorker(
            scriptStatus === undefined ? facts : { ...facts, scriptStatus },
            location.origin,
            scope,
          )
        ) {
          await other.unregister();
        }
      }
    } catch (error) {
      console.warn("service worker not registered:", error);
    }
  };
  if (document.readyState === "complete") void register();
  else addEventListener("load", () => void register(), { once: true });
}

/** Whether `worker` answers that it is the web client's, within a second. */
function askWhose(worker: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      resolve(false);
    }, ANSWER_MS);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(event.data?.app === "scuttlesaurus-web-client");
    };
    try {
      worker.postMessage({ type: "scuttlesaurus:who" }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

/** The HTTP status of `url`, or undefined when it cannot be fetched. */
async function statusOf(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url, { method: "HEAD", cache: "no-store" });
    await response.body?.cancel();
    return response.status;
  } catch {
    return undefined;
  }
}
