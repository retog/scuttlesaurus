/**
 * The viewer: who is signed in to the library, their role on the page's
 * node, and signing. Contract: `docs/SITES.md`, 2.4 ("Viewer role",
 * "Session"), 2.8 and 2.17.
 *
 * - The identity is the session of `web/src/lib/session.ts`: on-site the web
 *   client's, off-site the library's own (see `policy.ts`).
 * - The role is `anonymous` without a viewer, `visitor` without a node, else
 *   what `GET /api/community/role/<hex>` of the page's node answers
 *   (`pending` counts as `visitor`; {@link Viewer.pending} keeps it).
 * - `<html data-ss-viewer>` always carries the role, and `ss-viewer` is
 *   dispatched on `document` with `{ pubkey, role }` whenever either changes.
 * - {@link signEvent} opens the sign-in dialog when there is no viewer who
 *   can sign (2.4, "Session").
 * - The viewer's profile is read by a {@link ProfileReader}. The discussion
 *   elements install one that reads the relays of 2.12
 *   ({@link setProfileReader}); until then, on-site, the node's relay is read.
 *
 * @module
 */
import { effect } from "@preact/signals";
import type { Event, EventTemplate } from "@nostr/tools/core";
import { verifyEvent } from "@nostr/tools/pure";
import {
  localPicture,
  localProfile,
  session,
  type SessionMode,
  signEvent as sessionSign,
  storedKeyPubkey,
} from "../../src/lib/session.ts";
import { ON_SITE } from "./policy.ts";
import { nodeRole, nodeStatus, pageNode, relayOf } from "./node.ts";
import type { ProfileFields } from "./fields.ts";
import { relaySocket } from "./socket.ts";
import { openSignIn } from "./dialog.ts";

/** The values of `data-ss-viewer`. */
export type ViewerRole =
  | "anonymous"
  | "visitor"
  | "member"
  | "moderator"
  | "owner";

/** The viewer as elements see it. */
export interface Viewer {
  /** Hex pubkey, or `null` without a viewer. */
  pubkey: string | null;
  role: ViewerRole;
  /** How the identity signs; `null` without a viewer. */
  mode: SessionMode | null;
  /** Whether the viewer can sign (not read-only). */
  canSign: boolean;
  /** Whether the viewer has a pending join request on the page's node. */
  pending: boolean;
}

/** Reads the profile of a pubkey; `undefined` when not found. */
export type ProfileReader = (
  pubkey: string,
) => Promise<ProfileFields | undefined>;

const ANONYMOUS: Viewer = {
  pubkey: null,
  role: "anonymous",
  mode: null,
  canSign: false,
  pending: false,
};

let current: Viewer = ANONYMOUS;
const listeners = new Set<(viewer: Viewer) => void>();
let started = false;
let generation = 0;

/** The current viewer. */
export function getViewer(): Viewer {
  start();
  return current;
}

/** Call `callback` on every change of the viewer or role; returns the unsubscribe function. */
export function onViewer(callback: (viewer: Viewer) => void): () => void {
  start();
  listeners.add(callback);
  return () => listeners.delete(callback);
}

function publish(next: Viewer): void {
  const changed = next.pubkey !== current.pubkey || next.role !== current.role;
  const any = changed || next.mode !== current.mode ||
    next.pending !== current.pending;
  current = next;
  globalThis.document?.documentElement?.setAttribute(
    "data-ss-viewer",
    next.role,
  );
  if (!any) return;
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch (error) {
      console.error(error);
    }
  }
  if (changed) {
    globalThis.document?.dispatchEvent(
      new CustomEvent("ss-viewer", {
        detail: { pubkey: next.pubkey, role: next.role },
      }),
    );
  }
}

/** Map the API's answer to the viewer role. */
export function viewerRoleOf(
  apiRole: string | undefined,
): { role: ViewerRole; pending: boolean } {
  switch (apiRole) {
    case "owner":
    case "moderator":
    case "member":
      return { role: apiRole, pending: false };
    case "pending":
      return { role: "visitor", pending: true };
    default:
      return { role: "visitor", pending: false };
  }
}

async function update(): Promise<void> {
  const gen = ++generation;
  const s = session.value;
  if (!s) {
    publish(ANONYMOUS);
    return;
  }
  const base: Viewer = {
    pubkey: s.pubkey,
    role: "visitor",
    mode: s.mode,
    canSign: s.mode !== "readonly",
    pending: false,
  };
  const node = pageNode();
  // Keep a known role of the same pubkey while it is asked again.
  publish(
    current.pubkey === s.pubkey ? { ...base, role: current.role } : base,
  );
  if (!node) {
    publish(base);
    return;
  }
  try {
    const { role, pending } = viewerRoleOf(await nodeRole(node, s.pubkey));
    if (gen === generation) publish({ ...base, role, pending });
  } catch {
    if (gen === generation) publish(base);
  }
}

/** Ask the node for the viewer's role again (after joining, for example). */
export function refreshViewer(): Promise<void> {
  start();
  return update();
}

/** Start following the session; idempotent. Called by the first use. */
export function start(): void {
  if (started) return;
  started = true;
  globalThis.document?.documentElement?.setAttribute(
    "data-ss-viewer",
    "anonymous",
  );
  effect(() => {
    void session.value;
    void update();
  });
}

/**
 * A viewer who can sign: the current one, or whoever signs in through the
 * dialog that opens. Rejects when the dialog is closed without signing in.
 */
export async function requireSigner(): Promise<Viewer> {
  start();
  if (current.canSign) return current;
  await openSignIn({ reason: "sign" });
  if (!session.value || session.value.mode === "readonly") {
    throw new Error("Sign in to do this");
  }
  await update();
  return current;
}

/** Sign `template` as the viewer, opening the sign-in dialog if needed. */
export async function signEvent(template: EventTemplate): Promise<Event> {
  await requireSigner();
  return await sessionSign(template);
}

// --- The viewer's profile ---------------------------------------------------------

let reader: ProfileReader | undefined;
const profiles = new Map<string, Promise<ProfileFields | undefined>>();

/**
 * Install how profiles of viewers are read (the discussion elements read the
 * relays of 2.12). Clears the profiles read so far.
 */
export function setProfileReader(next: ProfileReader | undefined): void {
  reader = next;
  profiles.clear();
  for (const listener of [...listeners]) listener(current);
}

/** Parse kind 0 content; `undefined` when it is not a JSON object. */
export function parseProfile(content: string): ProfileFields | undefined {
  try {
    const value = JSON.parse(content) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    const out: ProfileFields = {};
    for (
      const key of [
        "name",
        "display_name",
        "about",
        "picture",
        "banner",
        "website",
        "nip05",
      ] as const
    ) {
      if (typeof value[key] === "string") out[key] = value[key] as string;
    }
    if (!out.display_name && typeof value.displayName === "string") {
      out.display_name = value.displayName;
    }
    return out;
  } catch {
    return undefined;
  }
}

/** The newest valid kind 0 of `pubkey` among `events`. */
export function newestProfile(
  events: readonly Event[],
  pubkey: string,
): ProfileFields | undefined {
  const newest = events
    .filter((e) => e.kind === 0 && e.pubkey === pubkey && verifyEvent(e))
    .sort((a, b) => b.created_at - a.created_at)[0];
  return newest ? parseProfile(newest.content) : undefined;
}

/** On-site without a reader: the node's relay. */
async function readFromNodeRelay(
  pubkey: string,
): Promise<ProfileFields | undefined> {
  const node = pageNode();
  if (!ON_SITE || !node) return undefined;
  const status = await nodeStatus(node).catch(() => undefined);
  const events = await relaySocket(relayOf(node, status)).fetch([
    { kinds: [0], authors: [pubkey], limit: 1 },
  ]);
  return newestProfile(events, pubkey);
}

/** The profile of `pubkey` (normally the viewer's), read once per page. */
export function readViewerProfile(
  pubkey: string,
): Promise<ProfileFields | undefined> {
  let hit = profiles.get(pubkey);
  if (!hit) {
    hit = (reader ?? readFromNodeRelay)(pubkey).catch(() => undefined);
    profiles.set(pubkey, hit);
  }
  return hit.then((read) => {
    if (!read) return keptProfile(pubkey);
    // Admitted, the picture not moved yet: the kept one meanwhile.
    const picture = storedKeyPubkey() === pubkey ? localPicture() : undefined;
    return picture && !read.picture ? { ...read, picture } : read;
  });
}

/**
 * The profile kept with the browser key (`localProfile`) for `pubkey`: a
 * person who signed up and is not admitted yet has it only in this browser,
 * since the node's relay does not take their events.
 */
function keptProfile(pubkey: string): ProfileFields | undefined {
  const kept = localProfile();
  const profile = kept && kept.pubkey === pubkey && verifyEvent(kept)
    ? parseProfile(kept.content)
    : undefined;
  const picture = storedKeyPubkey() === pubkey ? localPicture() : undefined;
  if (!picture) return profile;
  return { ...profile, picture: profile?.picture || picture };
}

/**
 * Read the viewer's profile afresh (after it changed) and show it again in
 * the elements that show the viewer.
 */
export function forgetViewerProfile(pubkey: string): void {
  profiles.delete(pubkey);
  for (
    const element of globalThis.document?.querySelectorAll("ss-login") ?? []
  ) {
    void (element as unknown as { refresh?: () => Promise<void> }).refresh?.();
  }
}
