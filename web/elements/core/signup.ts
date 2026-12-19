/**
 * The simple sign-up of the sign-in dialog (`dialog.ts`): for people who do
 * not know Nostr. Contract: `docs/SITES.md`, 2.8, 2.15 and 2.17.
 *
 * It creates a key kept in this browser (on-site only), signs a profile
 * (kind 0) with the name if one was given, and, when the page's node has a
 * community that takes join requests, sends one carrying that profile: the
 * node's relay takes the profile only once the person is admitted. The key is
 * not shown to the person.
 *
 * The profile may carry about, website and a picture. Until the person is
 * admitted, the relay and Blossom take nothing of theirs, so the picture is
 * kept in this browser as a small `data:` URL (downscaled here) and shown
 * from there; the profile sent with the request has no picture.
 * {@link migrateProfile} moves it to the node on the first page load after
 * admission: it uploads the picture to the node's Blossom and publishes a
 * newer kind 0 with its URL, which supersedes the one the node wrote from the
 * request.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import {
  createIdentity,
  dropLocalPicture,
  isSignedUpIdentity,
  keepLocalPicture,
  keepLocalProfile,
  localPicture,
  localProfile,
  markJoinRequested,
  markSignedUp,
  session,
  signEvent,
  storedKeyPubkey,
} from "../../src/lib/session.ts";
import { errorMessage, nodeRequest } from "./nip98.ts";
import { type Community, invalidateNode, nodeCommunity } from "./node.ts";

/** Longest name put in the profile. */
export const MAX_NAME = 100;
/** Longest message to the moderators the node accepts (2.15). */
export const MAX_MESSAGE = 500;

/** Longest about text put in the profile. */
export const MAX_ABOUT = 500;
/** Edge of the kept picture, in pixels. */
export const PICTURE_SIZE = 256;
/** Largest kept picture as a `data:` URL, in characters. */
export const MAX_PICTURE_CHARS = 120_000;

/** What the sign-up sends. */
export interface SignupInput {
  /** Display name; empty for none. */
  name: string;
  /** A few words for the moderators; empty for none. */
  message: string;
  /** About the person; empty for none. */
  about?: string;
  /** A website (http or https); empty for none. */
  website?: string;
  /** The picture, downscaled ({@link downscalePicture}); empty for none. */
  picture?: string;
}

/** The profile fields of `input` (without the picture), trimmed. */
export function profileFields(input: SignupInput): Record<string, string> {
  const out: Record<string, string> = {};
  const name = input.name.trim().slice(0, MAX_NAME);
  if (name) {
    out.name = name;
    out.display_name = name;
  }
  const about = (input.about ?? "").trim().slice(0, MAX_ABOUT);
  if (about) out.about = about;
  const website = normalizeWebsite(input.website ?? "");
  if (website) out.website = website;
  return out;
}

/** An http(s) URL from what the person typed (`example.org` too), or "". */
export function normalizeWebsite(value: string): string {
  const text = value.trim();
  if (!text) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text)
    ? text
    : `https://${text}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.href;
  } catch {
    return "";
  }
}

/**
 * Downscale an image file to at most {@link PICTURE_SIZE} pixels on its
 * longer edge, as a WebP (else JPEG) `data:` URL small enough to keep in the
 * browser's storage. Browser only (canvas).
 */
export async function downscalePicture(file: Blob): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Not a picture.");
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(
    1,
    PICTURE_SIZE / Math.max(bitmap.width, bitmap.height),
  );
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot resize pictures.");
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  for (
    const [type, quality] of [["image/webp", 0.82], ["image/jpeg", 0.8], [
      "image/jpeg",
      0.6,
    ]] as const
  ) {
    const url = canvas.toDataURL(type, quality);
    if (url.startsWith(`data:${type}`) && url.length <= MAX_PICTURE_CHARS) {
      return url;
    }
  }
  throw new Error("The picture is too large.");
}

/** The outcome of {@link signUp}. */
export interface SignupResult {
  pubkey: string;
  /** `none`: no join request was sent (no node, no community, requests off). */
  request: "pending" | "member" | "none";
}

/**
 * Thrown by {@link signUp} when the key was created and the person is signed
 * in with it, but no join request reached the node: the node could not be
 * asked whether its community takes requests, the request could not be sent,
 * or the node refused it. `detail` says which, in the node's words when it
 * gave any. The dialog keeps the form open and offers to try again.
 */
export class JoinRequestError extends Error {
  constructor(readonly detail: string) {
    super(`Your request to join was not sent. ${detail}`);
    this.name = "JoinRequestError";
  }
}

/** Whether `community` takes join requests. */
export function takesRequests(community: Community | null): boolean {
  return community?.joinRequests === "moderated";
}

/**
 * Sign up: create the key (or, after a failed request, reuse the key created
 * by the previous attempt, `retryKey`, with the profile and picture as the
 * form has them now), sign the profile and ask to join the community of
 * `node`. Throws a {@link JoinRequestError} when the community cannot be
 * read, the request cannot be sent or the node refuses it; the person is
 * signed in with the new key by then. Only a request the node took
 * marks the key as having asked (`<ss-join>` offers its form until then).
 */
export async function signUp(
  node: string | null,
  input: SignupInput,
  retryKey?: string,
): Promise<SignupResult> {
  const fields = profileFields(input);
  const message = input.message.trim();
  if ([...message].length > MAX_MESSAGE) {
    throw new Error(
      `The message is longer than ${MAX_MESSAGE} characters.`,
    );
  }
  let pubkey: string;
  let profile: Event | undefined;
  if (
    retryKey && storedKeyPubkey() === retryKey &&
    session.value?.pubkey === retryKey
  ) {
    pubkey = retryKey;
    profile = localProfile();
    if (Object.keys(fields).length > 0 || input.picture) {
      // The form may have changed since the failed attempt.
      profile = await signEvent({
        kind: 0,
        created_at: Math.max(
          Math.floor(Date.now() / 1000),
          (profile?.created_at ?? 0) + 1,
        ),
        tags: [],
        content: JSON.stringify(fields),
      });
      keepLocalProfile(profile);
    }
    if (input.picture) keepLocalPicture(input.picture);
  } else {
    const created = createIdentity(
      Object.keys(fields).length > 0 || input.picture
        ? { profile: fields }
        : {},
    );
    pubkey = created.pubkey;
    profile = created.profile;
    markSignedUp();
    if (input.picture) keepLocalPicture(input.picture);
  }
  if (!node) return { pubkey, request: "none" };
  // A node without a community answers 404 (null). A community that could
  // not be read is not "no community": the person meant to ask, so say so.
  let community: Community | null;
  try {
    community = await nodeCommunity(node);
  } catch {
    invalidateNode(node);
    throw new JoinRequestError("The site did not answer.");
  }
  if (!takesRequests(community)) return { pubkey, request: "none" };
  let response: Response;
  try {
    response = await nodeRequest(node, "/api/community/requests", {
      method: "POST",
      json: profile ? { message, profile } : { message },
      sign: signEvent,
    });
  } catch {
    throw new JoinRequestError("The site did not answer.");
  }
  if (response.status === 202 || response.status === 200) {
    await response.body?.cancel();
    markJoinRequested();
    invalidateNode(node);
    return { pubkey, request: response.status === 202 ? "pending" : "member" };
  }
  let text = await errorMessage(response);
  if (response.status === 429) {
    const wait = Number(response.headers.get("retry-after"));
    if (Number.isFinite(wait) && wait > 0) {
      text += ` Try again in ${Math.ceil(wait / 60)} minutes.`;
    }
  }
  throw new JoinRequestError(text);
}

/** How {@link migrateProfile} reaches the node (replaceable in tests). */
export interface MigrateIo {
  /** Upload to the node's Blossom (`PUT /upload`); resolves with the URL. */
  upload: (node: string, blob: Blob) => Promise<string>;
  /** Publish to the node's relay; rejects on a refusal. */
  publish: (node: string, event: Event) => Promise<void>;
  /**
   * The newest kind 0 of `pubkey` on the node's relay, signature checked;
   * `undefined` when there is none. Optional (tests).
   */
  current?: (node: string, pubkey: string) => Promise<Event | undefined>;
  /**
   * Whether the node takes uploads (its status says Blossom is on).
   * Optional (tests): assumed when absent.
   */
  uploads?: (node: string) => Promise<boolean>;
  /** Unix milliseconds (tests). */
  now?: () => number;
}

/** After a failed move, the next try waits this long, doubled each time. */
export const MIGRATE_RETRY_MS = 60 * 60 * 1000;
const MIGRATE_RETRY_MAX_MS = 24 * 60 * 60 * 1000;
const RETRY_KEY = "ss-migrate-retry";

interface RetryState {
  pubkey: string;
  /** Unix milliseconds before which no move is tried. */
  at: number;
  wait: number;
}

function readRetry(pubkey: string): RetryState | undefined {
  try {
    const state = JSON.parse(localStorage.getItem(RETRY_KEY) ?? "null");
    return state?.pubkey === pubkey && typeof state.at === "number" &&
        typeof state.wait === "number"
      ? state
      : undefined;
  } catch {
    return undefined;
  }
}

function writeRetry(state: RetryState | undefined): void {
  try {
    if (state) localStorage.setItem(RETRY_KEY, JSON.stringify(state));
    else localStorage.removeItem(RETRY_KEY);
  } catch {
    // storage unavailable: try again next time
  }
}

function contentOf(event: Event | undefined): Record<string, unknown> {
  try {
    const value = event ? JSON.parse(event.content) : {};
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : {};
  } catch {
    return {};
  }
}

/** A `data:` URL as a Blob. */
export function dataUrlBlob(dataUrl: string): Blob {
  const [head, data] = dataUrl.split(",", 2);
  const type = /^data:([^;]+);base64$/.exec(head)?.[1];
  if (!type || data === undefined) throw new Error("not a base64 data URL");
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type });
}

let migrating: Promise<boolean> | undefined;

/**
 * Once the person who signed up here is a member of the node's community,
 * move their profile to the node: upload the kept picture to Blossom, sign a
 * kind 0 with the kept fields and its URL, newer than the one the node wrote
 * from the request, publish it, then drop the kept picture. Without a kept
 * picture there is nothing to move: the node wrote the request's profile.
 * When the relay has a newer profile than the kept one (the person edited it
 * elsewhere), its fields are the ones kept; when that profile has a picture
 * already, the kept one is dropped without being uploaded.
 * Idempotent: resolves `false` when there is nothing to do, and runs once at
 * a time. A node that takes no uploads (no Blossom) is not asked: the
 * picture stays kept in this browser. A failure leaves the picture kept and
 * the next try waits an hour, then two, up to a day, instead of asking again
 * on every page load.
 */
export function migrateProfile(
  node: string,
  io: MigrateIo,
): Promise<boolean> {
  if (migrating) return migrating;
  migrating = (async () => {
    const picture = localPicture();
    const pubkey = storedKeyPubkey();
    if (!picture || !pubkey || session.value?.pubkey !== pubkey) return false;
    const now = io.now?.() ?? Date.now();
    const retry = readRetry(pubkey);
    if (retry && now < retry.at) return false;
    try {
      // A status that cannot be read counts as a failure, and waits too.
      if (io.uploads && !(await io.uploads(node))) return false;
      return await move(node, io, picture, pubkey);
    } catch (error) {
      const wait = retry
        ? Math.min(retry.wait * 2, MIGRATE_RETRY_MAX_MS)
        : MIGRATE_RETRY_MS;
      writeRetry({ pubkey, at: now + wait, wait });
      throw error;
    }
  })().finally(() => {
    migrating = undefined;
  });
  return migrating;
}

async function move(
  node: string,
  io: MigrateIo,
  picture: string,
  pubkey: string,
): Promise<boolean> {
  let kept = localProfile();
  const current = await io.current?.(node, pubkey);
  if (current && current.created_at > (kept?.created_at ?? 0)) {
    kept = current;
    if (typeof contentOf(current).picture === "string") {
      keepLocalProfile(current);
      dropLocalPicture();
      return false;
    }
  }
  const url = await io.upload(node, dataUrlBlob(picture));
  const fields = contentOf(kept);
  const event = await signEvent({
    kind: 0,
    // Newer than the profile the node wrote from the request (2.15), and
    // than any newer one on the relay.
    created_at: Math.max(
      Math.floor(Date.now() / 1000),
      (kept?.created_at ?? 0) + 1,
    ),
    tags: [],
    content: JSON.stringify({ ...fields, picture: url }),
  });
  await io.publish(node, event);
  keepLocalProfile(event);
  dropLocalPicture();
  writeRetry(undefined);
  return true;
}

/** Whether the viewer is a local identity of the sign-up (2.16, `<ss-join>`). */
export { isSignedUpIdentity };
