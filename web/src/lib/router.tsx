/**
 * A small History-API router.
 *
 * The route table (`ROUTES` in `route_match.ts`) is the single list of paths
 * of the client; `web/src/routes.ts` maps each route name to its view. Use
 * {@link Link} for in-app links, {@link navigate} for programmatic navigation
 * and {@link route} (or {@link useRoute}) to read where we are.
 *
 * All of them work with in-app paths (`/reads`), whatever base path the
 * client is served under (`/`, or `/app/` next to a site; see
 * `base_path.ts`): links and navigation add the base, the route removes it.
 *
 * Scroll positions are restored on back/forward; pushing a new entry scrolls
 * to the top. Lists keep what they had loaded per history entry
 * (`list_memory.ts`, keyed by {@link historyEntry}), so going back finds the
 * same rows and the restored position points at the same place.
 *
 * Contract: docs/SITES.md, 2.3 (the web client under `/app/`).
 *
 * @module
 */
import { computed, signal } from "@preact/signals";
import type { AnchorHTMLAttributes, ComponentChildren } from "preact";
import { appHref, BASE, stripBase } from "./base_path.ts";
import { resolveRoute, type Route } from "./route_match.ts";

export { matchPattern, ROUTES } from "./route_match.ts";
export type { Route, RouteName } from "./route_match.ts";
export { appHref } from "./base_path.ts";

function resolve(url: URL): Route {
  return resolveRoute(url, BASE);
}

const location_ = signal(new URL(globalThis.location.href));

/** The current route. Reading `.value` in a component subscribes to it. */
export const route = computed<Route>(() => resolve(location_.value));

/** Hook form of {@link route}. */
export function useRoute(): Route {
  return route.value;
}

// --- scroll restoration -----------------------------------------------------

history.scrollRestoration = "manual";
const scrollPositions = new Map<string, number>();
let entryKey = (history.state as { key?: string } | null)?.key ?? newKey();

function newKey(): string {
  return Math.random().toString(36).slice(2);
}

function remember(): void {
  scrollPositions.set(entryKey, globalThis.scrollY);
}

/** Key of the current history entry; changes on every navigation. */
export function historyEntry(): string {
  return entryKey;
}

let restoring = 0;
/** Where a restore still under way is headed; `undefined` when none is. */
let restoreTop: number | undefined;
/** The restore that set {@link restoreTop}. */
let restoreOwner = 0;

/** Where a row was before rows were put above it ({@link measureAnchor}). */
export interface AnchorSnapshot {
  el: HTMLElement;
  /** Its top on screen. */
  view: number;
  /** Its top in the page. */
  page: number;
  /** The reader (or a restore under way) was at the very top. */
  atTop: boolean;
}

/**
 * Before putting rows above the row `anchorKey` (a `data-row-key` inside
 * `container`): note where it is. Pass the result to {@link keepAnchor} once
 * the new rows are rendered.
 */
export function measureAnchor(
  container: HTMLElement | null,
  anchorKey: string | undefined,
): AnchorSnapshot | undefined {
  if (!container || anchorKey === undefined) return undefined;
  const key = typeof CSS !== "undefined" && CSS.escape
    ? CSS.escape(anchorKey)
    : anchorKey;
  const el = container.querySelector<HTMLElement>(`[data-row-key="${key}"]`);
  if (!el) return undefined;
  const view = el.getBoundingClientRect().top;
  return {
    el,
    view,
    page: view + globalThis.scrollY,
    atTop: restoreTop !== undefined ? restoreTop <= 0 : globalThis.scrollY <= 0,
  };
}

/**
 * After rows were put above a measured row: keep the reader's place.
 * Browsers with scroll anchoring (Chrome, Firefox) keep the row where it was
 * on screen themselves; Safari does not, so whatever it moved on screen is
 * scrolled back. A restore still under way is moved along by as much as the
 * row moved in the page. A reader at the very top, or a restore to the top,
 * stays there and sees the new rows.
 */
export function keepAnchor(snapshot: AnchorSnapshot | undefined): void {
  if (!snapshot || snapshot.atTop || !snapshot.el.isConnected) return;
  const view = snapshot.el.getBoundingClientRect().top;
  if (restoreTop !== undefined) {
    restoreTop += view + globalThis.scrollY - snapshot.page;
  }
  const onScreen = view - snapshot.view;
  if (onScreen !== 0) scrollBy(0, onScreen);
}

/**
 * Scroll to `top` once the view is there. A view whose content arrives a
 * little later (images, a list restored from memory, a first page still
 * loading) is not tall enough at once, so the scroll is tried again for a
 * while, until it lands, the reader scrolls (wheel, touch, a press on the
 * scrollbar, a key), or another navigation comes.
 */
function restore(top: number): void {
  const mine = ++restoring;
  restoreTop = top;
  restoreOwner = mine;
  const deadline = Date.now() + 2000;
  const stop = () => {
    if (restoring === mine) restoring++;
  };
  const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  for (const name of events) {
    addEventListener(name, stop, { once: true, passive: true });
  }
  const done = () => {
    for (const name of events) removeEventListener(name, stop);
    if (restoreOwner === mine) restoreTop = undefined;
  };
  const attempt = () => {
    if (mine !== restoring) return done();
    const target = restoreTop ?? top;
    scrollTo(0, target);
    if (Math.abs(globalThis.scrollY - target) <= 1 || Date.now() > deadline) {
      return done();
    }
    setTimeout(attempt, 50);
  };
  // Wait for the new view to render before scrolling.
  requestAnimationFrame(() => requestAnimationFrame(attempt));
}

history.replaceState({ key: entryKey }, "");

addEventListener("popstate", (event) => {
  remember();
  entryKey = (event.state as { key?: string } | null)?.key ?? newKey();
  location_.value = new URL(globalThis.location.href);
  restore(scrollPositions.get(entryKey) ?? 0);
});

/**
 * Navigate to an in-app path (with optional query and hash), such as
 * `/reads?tag=bees`. The base path is added here. An absolute URL of another
 * origin is loaded as a page.
 */
export function navigate(
  to: string,
  options: { replace?: boolean } = {},
): void {
  const url = new URL(appHref(to), globalThis.location.href);
  if (url.origin !== globalThis.location.origin) {
    globalThis.location.assign(url.href);
    return;
  }
  const same = url.href === globalThis.location.href;
  remember();
  entryKey = newKey();
  if (options.replace || same) {
    history.replaceState({ key: entryKey }, "", url);
  } else {
    history.pushState({ key: entryKey }, "", url);
  }
  location_.value = url;
  restore(0);
}

/**
 * Scroll to the element a fragment names and put the fragment into the
 * address, without loading a page. A `<base>` element makes the browser
 * resolve `href="#x"` against the base path instead of the current page, so
 * fragment links are handled here.
 */
function goToFragment(hash: string): void {
  const id = decodeURIComponent(hash.slice(1));
  const target = id ? document.getElementById(id) : null;
  // Relative URLs given to the History API resolve against <base> too.
  const { pathname, search } = globalThis.location;
  history.replaceState(history.state, "", pathname + search + hash);
  if (target) {
    target.scrollIntoView();
    if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) {
      target.setAttribute("tabindex", "-1");
    }
    target.focus({ preventScroll: true });
  }
}

/**
 * Click handler that turns clicks on same-origin anchors inside a container
 * into in-app navigation. Used by {@link Link} and by components that render
 * HTML (Markdown). Links below the base path become in-app navigation; links
 * elsewhere on the origin (the site, `/sparql`, the API) load normally.
 */
export function handleLinkClick(event: MouseEvent): void {
  if (
    event.defaultPrevented || event.button !== 0 || event.metaKey ||
    event.ctrlKey || event.shiftKey || event.altKey
  ) return;
  const anchor = (event.target as Element | null)?.closest?.("a");
  if (
    !anchor || anchor.target === "_blank" || anchor.hasAttribute("download")
  ) {
    return;
  }
  const href = anchor.getAttribute("href");
  if (!href) return;
  if (href.startsWith("#")) {
    event.preventDefault();
    goToFragment(href);
    return;
  }
  const url = new URL(href, document.baseURI);
  if (url.origin !== globalThis.location.origin) return;
  const path = stripBase(BASE, url.pathname);
  if (path === null) return;
  event.preventDefault();
  navigate(path + url.search + url.hash);
}

/**
 * Props of {@link Link}: an anchor with `to` (an in-app path such as
 * `/reads`) instead of `href`.
 */
export interface LinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "role"> {
  to: string;
  children?: ComponentChildren;
}

/** An in-app link: normal anchor semantics, navigation without reload. */
export function Link({ to, children, onClick, ...rest }: LinkProps) {
  return (
    <a
      {...rest}
      href={appHref(to)}
      onClick={(event) => {
        const native = event as unknown as MouseEvent;
        (onClick as unknown as ((e: MouseEvent) => void) | undefined)?.(native);
        handleLinkClick(native);
      }}
    >
      {children}
    </a>
  );
}

/**
 * Whether the in-app `pathname` is at or below the in-app path `base` (`/`
 * only matches exactly). Handy for `aria-current` on navigation items.
 */
export function isActive(base: string, pathname: string): boolean {
  return base === "/"
    ? pathname === "/"
    : pathname === base || pathname.startsWith(base + "/");
}
