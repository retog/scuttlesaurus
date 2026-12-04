/**
 * The relays of a discussion element: home relays chosen by the page, viewer
 * relays chosen by the viewer. Contract: `docs/SITES.md`, 2.12.
 *
 * - {@link homeRelaysOf}: the element's `relays` attribute, else
 *   `<meta name="ss-relays">`, else on-site the relay of the node, else none.
 * - {@link ViewerRelays} are kept in `localStorage` under `ss-relays`
 *   ({@link loadViewerRelays}, {@link setViewerRelays}). A change is announced
 *   to every element of the page ({@link onViewerRelays}) and as an
 *   `ss-relays` event on `document`.
 * - {@link effectiveViewerRelays}: the union of the relays added by hand and,
 *   with `nip65`, those of the viewer's kind 10002 list; normalized, without
 *   the home relays, `wss:` only (and `ws:` when the page is not served over
 *   HTTPS), cut to 8 read and 8 write relays.
 *
 * The library contacts no relay that is neither a home relay nor a viewer
 * relay (the one exception, sanctioned by 2.13, is learning the kind and
 * author of a root event from the relay hints of its `nevent1…` or from the
 * node, see `root.ts`).
 *
 * @module
 */
import { normalizeURL } from "@nostr/tools/utils";
import type { Event } from "@nostr/tools/core";
import { nodeOf, nodeStatus, relayOf } from "../core/node.ts";
import { ON_SITE } from "../core/policy.ts";

/** The viewer's settings (2.12). */
export interface ViewerRelays {
  /** Publish to the home relays as well; default true. */
  home: boolean;
  /** Take relays from the viewer's kind 10002 list. */
  nip65: boolean;
  /** Relay URLs added by hand. */
  read: string[];
  write: string[];
}

/** The `localStorage` key of {@link ViewerRelays}. */
export const VIEWER_RELAYS_KEY = "ss-relays";

/** The most read and the most write viewer relays used. */
export const MAX_VIEWER_RELAYS = 8;

/** The default settings. */
export function defaultViewerRelays(): ViewerRelays {
  return { home: true, nip65: false, read: [], write: [] };
}

/**
 * A relay URL normalized as relay IRIs are (`docs/DATA-MODEL.md`, "IRIs"):
 * lower-case scheme and host, default port removed, fragment removed, a path
 * always present. `http(s):` becomes `ws(s):`. `undefined` when it is not a
 * usable `ws:` or `wss:` URL.
 */
export function normalizeRelayUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  if (!/^(wss?|https?):\/\//i.test(text)) return undefined;
  try {
    const normalized = normalizeURL(text);
    const url = new URL(normalized);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return undefined;
    if (!url.hostname || url.username || url.password) return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

/** Relay URLs separated by spaces (or commas), normalized, without duplicates. */
export function parseRelayList(value: string | null | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  for (const part of value.split(/[\s,]+/)) {
    const url = normalizeRelayUrl(part);
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

/** Whether `url` may be used as a viewer relay on a page served with `pageProtocol`. */
export function allowedScheme(url: string, pageProtocol?: string): boolean {
  if (url.startsWith("wss://")) return true;
  return url.startsWith("ws://") && pageProtocol !== "https:";
}

/** Parse stored settings; anything malformed falls back to the defaults. */
export function parseViewerRelays(text: string | null): ViewerRelays {
  const out = defaultViewerRelays();
  if (!text) return out;
  try {
    const value = JSON.parse(text) as Partial<
      Record<keyof ViewerRelays, unknown>
    >;
    if (!value || typeof value !== "object") return out;
    if (typeof value.home === "boolean") out.home = value.home;
    if (typeof value.nip65 === "boolean") out.nip65 = value.nip65;
    for (const key of ["read", "write"] as const) {
      const list = value[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const url = normalizeRelayUrl(entry);
        if (url && !out[key].includes(url)) out[key].push(url);
      }
    }
  } catch {
    // defaults
  }
  return out;
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The viewer's settings from `localStorage`. */
export function loadViewerRelays(): ViewerRelays {
  return parseViewerRelays(storage()?.getItem(VIEWER_RELAYS_KEY) ?? null);
}

const listeners = new Set<(relays: ViewerRelays) => void>();

/**
 * Store new settings, tell every element of the page and dispatch
 * `ss-relays` on `document` with `detail: ViewerRelays`.
 */
export function setViewerRelays(next: ViewerRelays): ViewerRelays {
  const clean = parseViewerRelays(JSON.stringify(next));
  storage()?.setItem(VIEWER_RELAYS_KEY, JSON.stringify(clean));
  nip65Cache.clear();
  for (const listener of [...listeners]) {
    try {
      listener(clean);
    } catch (error) {
      console.error(error);
    }
  }
  globalThis.document?.dispatchEvent(
    new CustomEvent("ss-relays", { detail: clean }),
  );
  return clean;
}

/** Call `callback` on every change of the settings; returns the unsubscribe function. */
export function onViewerRelays(
  callback: (relays: ViewerRelays) => void,
): () => void {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

/** The read and write relays of a kind 10002 event (NIP-65), normalized. */
export function nip65Relays(
  event: Pick<Event, "tags"> | undefined,
): { read: string[]; write: string[] } {
  const read: string[] = [];
  const write: string[] = [];
  for (const tag of event?.tags ?? []) {
    if (tag[0] !== "r") continue;
    const url = normalizeRelayUrl(tag[1]);
    if (!url) continue;
    const marker = tag[2];
    if ((!marker || marker === "read") && !read.includes(url)) read.push(url);
    if ((!marker || marker === "write") && !write.includes(url)) {
      write.push(url);
    }
  }
  return { read, write };
}

/** The viewer relays in effect. */
export interface EffectiveViewerRelays {
  read: string[];
  write: string[];
}

/**
 * The effective viewer relays (2.12): the relays added by hand, then those of
 * the kind 10002 list (when `settings.nip65`), normalized, without the home
 * relays, with allowed schemes only, cut to 8 read and 8 write relays.
 */
export function effectiveViewerRelays(
  settings: ViewerRelays,
  nip65: { read: string[]; write: string[] } | undefined,
  home: readonly string[],
  pageProtocol: string | undefined,
): EffectiveViewerRelays {
  const homeSet = new Set(
    home.map((url) => normalizeRelayUrl(url) ?? url),
  );
  const pick = (lists: (readonly string[])[]) => {
    const out: string[] = [];
    for (const list of lists) {
      for (const entry of list) {
        const url = normalizeRelayUrl(entry);
        if (!url || homeSet.has(url) || out.includes(url)) continue;
        if (!allowedScheme(url, pageProtocol)) continue;
        out.push(url);
      }
    }
    return out.slice(0, MAX_VIEWER_RELAYS);
  };
  const fromList = settings.nip65 ? nip65 : undefined;
  return {
    read: pick([settings.read, fromList?.read ?? []]),
    write: pick([settings.write, fromList?.write ?? []]),
  };
}

/** The relays named by `<meta name="ss-relays">`, normalized. */
export function metaHomeRelays(
  doc: Document | undefined = globalThis.document,
): string[] {
  return parseRelayList(
    doc?.querySelector('meta[name="ss-relays"]')?.getAttribute("content"),
  );
}

/**
 * The home relays of `element` (2.12): its `relays` attribute, else
 * `<meta name="ss-relays">`, else on-site the node's relay, else none. As
 * for viewer relays, only `wss:` URLs are used, and `ws:` when the page
 * (`protocol`) is not served over HTTPS: a browser refuses the others.
 */
export async function homeRelaysOf(
  element: Element,
  protocol: string | undefined = pageProtocol(),
): Promise<string[]> {
  const allowed = (list: string[]) =>
    list.filter((url) => allowedScheme(url, protocol));
  if (element.hasAttribute("relays")) {
    const listed = allowed(parseRelayList(element.getAttribute("relays")));
    if (listed.length > 0) return listed;
  }
  const meta = allowed(metaHomeRelays(element.ownerDocument));
  if (meta.length > 0) return meta;
  const node = nodeOf(element);
  if (!ON_SITE || !node) return [];
  const status = await nodeStatus(node).catch(() => undefined);
  const url = normalizeRelayUrl(relayOf(node, status));
  return url ? allowed([url]) : [];
}

/** Protocol of the page (`https:`, `http:`, …), if known. */
export function pageProtocol(): string | undefined {
  return globalThis.location?.protocol;
}

// --- The viewer's kind 10002 list --------------------------------------------------

/** Reads the newest kind 10002 event of `pubkey` from `relays`. */
export type ListReader = (
  pubkey: string,
  relays: readonly string[],
) => Promise<Event | undefined>;

const nip65Cache = new Map<string, Promise<Event | undefined>>();

/**
 * The viewer's kind 10002 list, read once per page from the home relays and
 * the relays added by hand (2.12), with `reader` (see `pool.ts`).
 */
export function viewerList(
  pubkey: string,
  home: readonly string[],
  settings: ViewerRelays,
  reader: ListReader,
): Promise<Event | undefined> {
  const relays = [
    ...new Set([...home, ...settings.read, ...settings.write]),
  ].filter((url) => allowedScheme(url, pageProtocol()) || home.includes(url));
  const key = `${pubkey} ${[...relays].sort().join(" ")}`;
  let hit = nip65Cache.get(key);
  if (!hit) {
    hit = reader(pubkey, relays).catch(() => undefined);
    nip65Cache.set(key, hit);
  }
  return hit;
}

/** Forget the lists read so far (tests, a new viewer). */
export function clearViewerLists(): void {
  nip65Cache.clear();
}

/** One row of `<ss-relays>`. */
export interface RelayRow {
  url: string;
  group: "home" | "manual" | "nip65";
  read: boolean;
  write: boolean;
}

/**
 * The rows of `<ss-relays>`: the home relays (read; write while `home` is
 * on), then the relays added by hand, then those of the kind 10002 list
 * (with `nip65`). A relay appears once, in its first group.
 */
export function relayRows(
  home: readonly string[],
  settings: ViewerRelays,
  nip65: { read: string[]; write: string[] } | undefined,
): RelayRow[] {
  const rows: RelayRow[] = [];
  const add = (row: RelayRow) => {
    if (!rows.some((r) => r.url === row.url)) rows.push(row);
  };
  for (const url of home) {
    add({ url, group: "home", read: true, write: settings.home });
  }
  for (const url of [...settings.read, ...settings.write]) {
    add({
      url,
      group: "manual",
      read: settings.read.includes(url),
      write: settings.write.includes(url),
    });
  }
  if (settings.nip65 && nip65) {
    for (const url of [...nip65.read, ...nip65.write]) {
      add({
        url,
        group: "nip65",
        read: nip65.read.includes(url),
        write: nip65.write.includes(url),
      });
    }
  }
  return rows;
}
