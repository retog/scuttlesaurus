/**
 * Registers the service worker (`web/static/sw.js`), which makes the client
 * installable, opens it offline and receives shares.
 *
 * The worker is registered at `<base>sw.js` with the client's base path as
 * scope: `/` without a site, `/app/` next to a site (docs/SITES.md, 2.3). A
 * worker of this origin registered under another scope, such as one from
 * before a site was added, is unregistered, so that it cannot answer for
 * pages of the site.
 *
 * @module
 */
import { appHref, BASE } from "./base_path.ts";

/** Register the service worker once the page has loaded. Never throws. */
export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || !globalThis.isSecureContext) return;
  const register = async () => {
    try {
      const scope = new URL(BASE, location.origin).href;
      await navigator.serviceWorker.register(appHref("/sw.js"), { scope });
      for (const other of await navigator.serviceWorker.getRegistrations()) {
        const url = other.active?.scriptURL ?? other.installing?.scriptURL ??
          other.waiting?.scriptURL ?? "";
        if (other.scope !== scope && url.endsWith("/sw.js")) {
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
