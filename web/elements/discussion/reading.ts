/**
 * Reading the relays of a discussion element: which relays an element uses,
 * the viewer's lists (kind 10002, kind 10000), authors' profiles (kind 0) and
 * the viewer's profile for `<ss-login>`. Contract: `docs/SITES.md`, 2.8
 * ("The viewer's profile is read from the relays of 2.12"), 2.12 and 2.13
 * ("Profiles", "Hiding").
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { ProfileFields } from "../core/fields.ts";
import { getViewer, parseProfile, setProfileReader } from "../core/viewer.ts";
import { batches, fetchEach, newestPerAuthor } from "./pool.ts";
import {
  type EffectiveViewerRelays,
  effectiveViewerRelays,
  homeRelaysOf,
  loadViewerRelays,
  nip65Relays,
  onViewerRelays,
  pageProtocol,
  viewerList,
  type ViewerRelays,
} from "./relays.ts";

/** The relays of one element (2.12). */
export interface ElementRelays {
  /** Home relays, chosen by the page. */
  home: string[];
  /** Effective viewer relays. */
  viewer: EffectiveViewerRelays;
  /** The viewer's settings. */
  settings: ViewerRelays;
}

/** The newest event of `kind` by `pubkey` on `relays`, verified. */
export async function readNewest(
  kind: number,
  pubkey: string,
  relays: readonly string[],
): Promise<Event | undefined> {
  if (relays.length === 0) return undefined;
  const answers = await fetchEach(relays, [
    { kinds: [kind], authors: [pubkey], limit: 1 },
  ]);
  const events = [...answers.values()].flatMap((a) => a.events)
    .filter((e) => e.kind === kind && e.pubkey === pubkey);
  return newestPerAuthor(events).get(pubkey);
}

/** The home and viewer relays of `element`, with the viewer's kind 10002 list when enabled. */
export async function relaysOf(element: Element): Promise<ElementRelays> {
  const home = await homeRelaysOf(element);
  const settings = loadViewerRelays();
  const pubkey = getViewer().pubkey;
  let list: { read: string[]; write: string[] } | undefined;
  if (settings.nip65 && pubkey) {
    const event = await viewerList(
      pubkey,
      home,
      settings,
      (author, relays) => readNewest(10002, author, relays),
    );
    list = nip65Relays(event);
  }
  return {
    home,
    settings,
    viewer: effectiveViewerRelays(settings, list, home, pageProtocol()),
  };
}

/** The relays a discussion element reads (home first), honoring `viewer-relays="off"`. */
export function readRelays(
  relays: ElementRelays,
  viewerRelaysOn: boolean,
): string[] {
  const out = [...relays.home];
  if (viewerRelaysOn) {
    for (const url of relays.viewer.read) if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** The pubkeys of the viewer's public mute list (kind 10000 `p` tags). */
export function mutedOf(event: Event | undefined): Set<string> {
  return new Set(
    (event?.tags ?? []).filter((t) => t[0] === "p" && t[1]).map((t) => t[1]),
  );
}

const profileCache = new Map<string, ProfileFields>();

/**
 * The profiles of `authors` (2.13, "Profiles"): `{"kinds":[0],"authors":[…]}`
 * in batches of at most 100 from `home`, then for the authors still missing
 * from `viewer`. The newest per author is used.
 */
export async function readProfiles(
  authors: Iterable<string>,
  home: readonly string[],
  viewer: readonly string[],
): Promise<Map<string, ProfileFields>> {
  const out = new Map<string, ProfileFields>();
  let missing: string[] = [];
  for (const pubkey of new Set(authors)) {
    const hit = profileCache.get(pubkey);
    if (hit) out.set(pubkey, hit);
    else missing.push(pubkey);
  }
  for (const relays of [home, viewer.filter((url) => !home.includes(url))]) {
    if (missing.length === 0 || relays.length === 0) continue;
    const found: Event[] = [];
    for (const batch of batches(missing, 100)) {
      const answers = await fetchEach(relays, [
        { kinds: [0], authors: batch },
      ]);
      for (const answer of answers.values()) {
        found.push(...answer.events.filter((e) => e.kind === 0));
      }
    }
    for (const [pubkey, event] of newestPerAuthor(found)) {
      if (!missing.includes(pubkey)) continue;
      const profile = parseProfile(event.content);
      if (!profile) continue;
      out.set(pubkey, profile);
      profileCache.set(pubkey, profile);
    }
    missing = missing.filter((pubkey) => !out.has(pubkey));
  }
  return out;
}

/** Forget the profiles read (tests). */
export function clearProfiles(): void {
  profileCache.clear();
}

/**
 * Install the reader of the viewer's profile (2.8): the page's home relays
 * (`<meta name="ss-relays">`, else on-site the node's relay), then the
 * viewer read relays.
 */
export function installViewerProfileReader(): void {
  const reader = async (pubkey: string) => {
    const root = globalThis.document?.documentElement;
    if (!root) return undefined;
    const relays = await relaysOf(root);
    const found = await readProfiles(
      [pubkey],
      relays.home,
      relays.viewer.read,
    );
    return found.get(pubkey);
  };
  setProfileReader(reader);
  // Other relays may know a profile the earlier ones did not.
  onViewerRelays(() => setProfileReader(reader));
}
