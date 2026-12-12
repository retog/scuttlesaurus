/**
 * Identity: who is using the client and how events get signed.
 *
 * Four modes: `extension` (NIP-07 `window.nostr`), `remote` (a signer app
 * reached over NIP-46 "Nostr Connect"; see `remote_signer.ts`), `local` (a
 * secret key kept in this browser's localStorage, readable by any script on
 * this origin) and `readonly` (a public key only).
 *
 * A local key stays in the browser when the person signs out: signing out
 * ends the session only, and {@link resumeStoredKey} signs in with the key
 * again. Only {@link forgetStoredKey} deletes it (the identity is then lost
 * unless the person saved the key elsewhere). Signing in another way keeps
 * it as well; signing in with another secret key replaces it.
 *
 * In `remote` mode the user's secret key is not in the browser at all. What
 * is stored next to the session (localStorage, unencrypted, like a local key)
 * is only what reconnects to the signer: this browser's own client secret key,
 * the signer's pubkey and the relays. The session is restored from it at once
 * on a reload; the connection is re-established in the background and on the
 * first signature.
 *
 * The element library shares this module: on-site with the same storage keys
 * as the web client, off-site with keys of its own and without `local` mode
 * (see `session_policy.ts`; contract: `docs/SITES.md`, 2.4 and 2.17).
 *
 * @module
 */
import { computed, signal } from "@preact/signals";
import type { Event, EventTemplate } from "@nostr/tools/core";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "@nostr/tools/pure";
import * as nip19 from "@nostr/tools/nip19";
import * as nip44 from "@nostr/tools/nip44";
import { bytesToHex, hexToBytes } from "@nostr/tools/utils";
import { parsePubkey } from "./nostr.ts";
import {
  publish as publishToRelay,
  UnconfirmedError,
  useIdentity,
} from "./relay.ts";
import { UnconfirmedEvents } from "./unconfirmed.ts";
import {
  cryptRemote,
  disconnectRemote,
  type RemoteConnectionData,
  restoreRemote,
  signRemote,
  warmUpRemote,
} from "./remote_signer.ts";
import { sessionPolicy } from "./session_policy.ts";

/** How the current identity signs. */
export type SessionMode = "extension" | "remote" | "local" | "readonly";

/** The logged-in identity. */
export interface Session {
  /** Hex public key. */
  pubkey: string;
  mode: SessionMode;
}

/** The NIP-07 provider interface. */
export interface Nip07 {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<Event>;
  /** NIP-44 encryption, offered by most extensions. */
  nip44?: {
    encrypt(peer: string, plaintext: string): Promise<string>;
    decrypt(peer: string, ciphertext: string): Promise<string>;
  };
}

declare global {
  interface Window {
    nostr?: Nip07;
  }
}

// The keys follow the policy in force when this module is evaluated (see
// `session_policy.ts`): the web client's, or the element library's off-site.
const SESSION_KEY = `${sessionPolicy.prefix}session`;
const SECRET_KEY = `${sessionPolicy.prefix}secretKey`;
/** NIP-46 reconnect data: the client key (not the user's), signer and relays. */
const REMOTE_KEY = `${sessionPolicy.prefix}remote`;
/**
 * The profile (signed kind 0) of the local key, kept while relays may not
 * have it yet, such as for a person who has asked to join a community.
 */
const PROFILE_KEY = `${sessionPolicy.prefix}localProfile`;
/**
 * Whether the local key was created by the simple sign-up, which sends the
 * join request itself: `"1"`, kept with the key.
 */
const SIGNED_UP_KEY = `${sessionPolicy.prefix}signedUp`;
/**
 * Whether the node took the join request of the sign-up's key (answered 200
 * or 202): `"1"`, kept with the key. Until then `<ss-join>` offers its form,
 * so that a request that failed can be sent again.
 */
const JOIN_REQUESTED_KEY = `${sessionPolicy.prefix}joinRequested`;
/**
 * The profile picture of the local key while it waits for admission: a small
 * `data:image/...` URL (`{ pubkey, dataUrl }`), moved to the node once the
 * person is a member (the relay and Blossom take nothing of theirs before).
 */
const PICTURE_KEY = `${sessionPolicy.prefix}localPicture`;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // storage unavailable: identity lasts for this page view
  }
}

function loadRemote(): RemoteConnectionData | null {
  try {
    const data = JSON.parse(read(REMOTE_KEY) ?? "null") as
      | Partial<RemoteConnectionData>
      | null;
    const hex = /^[0-9a-f]{64}$/;
    if (
      !data || !hex.test(data.clientSecretKey ?? "") ||
      !hex.test(data.signerPubkey ?? "") || !hex.test(data.userPubkey ?? "") ||
      !Array.isArray(data.relays) || data.relays.length === 0 ||
      !data.relays.every((r) => typeof r === "string")
    ) return null;
    return data as RemoteConnectionData;
  } catch {
    return null;
  }
}

function load(): Session | null {
  try {
    const parsed = JSON.parse(read(SESSION_KEY) ?? "null") as Session | null;
    if (!parsed || !/^[0-9a-f]{64}$/.test(parsed.pubkey)) return null;
    if (parsed.mode === "local" && !read(SECRET_KEY)) return null;
    if (parsed.mode === "local" && !sessionPolicy.allowLocal) return null;
    if (!["extension", "remote", "local", "readonly"].includes(parsed.mode)) {
      return null;
    }
    if (parsed.mode === "remote") {
      const remote = loadRemote();
      if (!remote || remote.userPubkey !== parsed.pubkey) return null;
      // Restored at once; the signer is contacted in the background.
      restoreRemote(remote);
      queueMicrotask(() => void warmUpRemote());
    }
    return { pubkey: parsed.pubkey, mode: parsed.mode };
  } catch {
    return null;
  }
}

/** The current identity, or `null`. Persisted in localStorage. */
export const session = signal<Session | null>(load());

/** Whether the current identity can sign events. */
export const canSign = computed(() => {
  const s = session.value;
  return s !== null && s.mode !== "readonly";
});

function setSession(next: Session | null): void {
  // A connection authenticated as the previous identity is not reused.
  useIdentity(next?.pubkey ?? null);
  session.value = next;
  write(SESSION_KEY, next ? JSON.stringify(next) : null);
}

/** Whether a NIP-07 provider is present in this browser. */
export function hasExtension(): boolean {
  return typeof globalThis.window?.nostr?.getPublicKey === "function";
}

/** Log in with the NIP-07 browser extension. Throws if it is missing or refuses. */
export async function loginWithExtension(): Promise<Session> {
  const provider = globalThis.window?.nostr;
  if (!provider) throw new Error("No Nostr extension found in this browser");
  const pubkey = await provider.getPublicKey();
  forgetRemote();
  const next: Session = { pubkey, mode: "extension" };
  setSession(next);
  return next;
}

/**
 * Sign in with a signer app that has just connected (NIP-46, see
 * `remote_signer.ts`). Stores what is needed to reconnect after a reload.
 */
export function loginWithRemote(data: RemoteConnectionData): Session {
  // The connection is already the active one: do not tear it down here.
  write(REMOTE_KEY, JSON.stringify(data));
  const next: Session = { pubkey: data.userPubkey, mode: "remote" };
  setSession(next);
  return next;
}

/** End a signer app connection and drop what reconnects it. */
function forgetRemote(): void {
  write(REMOTE_KEY, null);
  disconnectRemote();
}

function parseSecretKey(input: string): Uint8Array {
  const value = input.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return hexToBytes(value.toLowerCase());
  try {
    const decoded = nip19.decode(value);
    if (decoded.type === "nsec") return decoded.data;
  } catch {
    // fall through
  }
  throw new Error("That is not a valid nsec or 64-character hex key");
}

/** Whether this session may keep a secret key in the browser (`local` mode). */
export function localKeysAllowed(): boolean {
  return sessionPolicy.allowLocal;
}

/**
 * Log in with a secret key (nsec or hex); it is kept in localStorage. Throws
 * where the session policy does not allow it (the element library off-site).
 */
export function loginWithSecretKey(nsecOrHex: string): Session {
  if (!sessionPolicy.allowLocal) {
    throw new Error("A secret key cannot be kept on this page");
  }
  return useSecretKey(parseSecretKey(nsecOrHex));
}

/**
 * Keep `secret` in this browser (with its signed `profile`, if given) and
 * make it the identity. The profile is stored before the session changes,
 * so that whoever reacts to the change finds it.
 */
function useSecretKey(secret: Uint8Array, profile?: Event): Session {
  const next: Session = { pubkey: getPublicKey(secret), mode: "local" };
  forgetRemote();
  if (storedKeyPubkey() !== next.pubkey) {
    write(PROFILE_KEY, null);
    write(SIGNED_UP_KEY, null);
    write(JOIN_REQUESTED_KEY, null);
    write(PICTURE_KEY, null);
  }
  write(SECRET_KEY, bytesToHex(secret));
  if (profile) write(PROFILE_KEY, JSON.stringify(profile));
  setSession(next);
  return next;
}

/**
 * The hex pubkey of the secret key kept in this browser, whether or not it is
 * the current identity; `null` without one, or where the session policy does
 * not allow local keys.
 */
export function storedKeyPubkey(): string | null {
  if (!sessionPolicy.allowLocal) return null;
  const secret = read(SECRET_KEY);
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) return null;
  try {
    return getPublicKey(hexToBytes(secret));
  } catch {
    return null;
  }
}

/** Sign in again with the secret key kept in this browser. */
export function resumeStoredKey(): Session {
  const pubkey = storedKeyPubkey();
  if (!pubkey) throw new Error("No key is kept in this browser");
  forgetRemote();
  const next: Session = { pubkey, mode: "local" };
  setSession(next);
  return next;
}

/**
 * Delete the secret key kept in this browser, and its profile; ends the
 * session when it is that key's. The identity is lost unless the person saved
 * the key elsewhere.
 */
export function forgetStoredKey(): void {
  write(SECRET_KEY, null);
  write(PROFILE_KEY, null);
  write(SIGNED_UP_KEY, null);
  write(JOIN_REQUESTED_KEY, null);
  write(PICTURE_KEY, null);
  if (session.value?.mode === "local") setSession(null);
}

/**
 * Keep the signed profile (kind 0) of the local key in this browser, for when
 * relays do not have it yet. Ignored for an event of another key.
 */
export function keepLocalProfile(event: Event): void {
  if (event.kind !== 0 || event.pubkey !== storedKeyPubkey()) return;
  write(PROFILE_KEY, JSON.stringify(event));
}

/** Mark the local key as created by the simple sign-up (see SIGNED_UP_KEY). */
export function markSignedUp(): void {
  if (storedKeyPubkey()) write(SIGNED_UP_KEY, "1");
}

/**
 * Whether the current identity is the local key created by the simple
 * sign-up.
 */
export function isSignedUpIdentity(): boolean {
  const current = session.value;
  return current?.mode === "local" && read(SIGNED_UP_KEY) === "1" &&
    storedKeyPubkey() === current.pubkey;
}

/** Note that the node took the join request of the sign-up's key. */
export function markJoinRequested(): void {
  if (isSignedUpIdentity()) write(JOIN_REQUESTED_KEY, "1");
}

/**
 * Whether the current identity is the sign-up's key and the node took its
 * join request ({@link markJoinRequested}).
 */
export function hasRequestedToJoin(): boolean {
  return isSignedUpIdentity() && read(JOIN_REQUESTED_KEY) === "1";
}

/** Keep a picture (a `data:image/` URL) for the local key until admission. */
export function keepLocalPicture(dataUrl: string): void {
  const pubkey = storedKeyPubkey();
  if (!pubkey || !/^data:image\/(jpeg|webp|png);base64,/.test(dataUrl)) {
    return;
  }
  write(PICTURE_KEY, JSON.stringify({ pubkey, dataUrl }));
}

/** The picture kept by {@link keepLocalPicture}, if it is the local key's. */
export function localPicture(): string | undefined {
  try {
    const kept = JSON.parse(read(PICTURE_KEY) ?? "null") as
      | { pubkey?: string; dataUrl?: string }
      | null;
    if (!kept || kept.pubkey !== storedKeyPubkey()) return undefined;
    return typeof kept.dataUrl === "string" ? kept.dataUrl : undefined;
  } catch {
    return undefined;
  }
}

/** Drop the kept picture (it has been moved to the node). */
export function dropLocalPicture(): void {
  write(PICTURE_KEY, null);
}

/** The profile kept by {@link keepLocalProfile}, if it is the local key's. */
export function localProfile(): Event | undefined {
  try {
    const event = JSON.parse(read(PROFILE_KEY) ?? "null") as Event | null;
    if (
      !event || event.kind !== 0 || typeof event.content !== "string" ||
      event.pubkey !== storedKeyPubkey()
    ) return undefined;
    return event;
  } catch {
    return undefined;
  }
}

/**
 * Generate a fresh identity and log in with it. It replaces a key kept in
 * this browser before. Returns the nsec; the person learns of it as the
 * caller decides (the sign-up of the element library does not show it).
 */
export function createIdentity(options: {
  /** Fields of a profile (kind 0) to sign with the new key and keep. */
  profile?: Record<string, string>;
} = {}): {
  nsec: string;
  npub: string;
  pubkey: string;
  /** The signed profile, when `options.profile` was given. */
  profile?: Event;
} {
  if (!sessionPolicy.allowLocal) {
    throw new Error("A secret key cannot be created on this page");
  }
  const secret = generateSecretKey();
  const profile = options.profile
    ? finalizeEvent({
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: JSON.stringify(options.profile),
    }, secret)
    : undefined;
  const session = useSecretKey(secret, profile);
  return {
    nsec: nip19.nsecEncode(secret),
    npub: nip19.npubEncode(session.pubkey),
    pubkey: session.pubkey,
    ...(profile ? { profile } : {}),
  };
}

/** Browse as somebody else without signing: npub, nprofile or hex. */
export function loginReadOnly(npubOrHex: string): Session {
  const pubkey = parsePubkey(npubOrHex);
  if (!pubkey) throw new Error("That is not a valid npub or public key");
  forgetRemote();
  const next: Session = { pubkey, mode: "readonly" };
  setSession(next);
  return next;
}

/**
 * The `nsec` of a key kept in this browser, for the person to copy. `undefined`
 * unless the current identity is a local key.
 */
export function revealSecretKey(): string | undefined {
  if (session.value?.mode !== "local") return undefined;
  const secret = read(SECRET_KEY);
  if (!secret) return undefined;
  return nip19.nsecEncode(hexToBytes(secret));
}

/**
 * Sign out: end the session. A secret key kept in this browser stays (see
 * {@link resumeStoredKey} and {@link forgetStoredKey}); a signer app
 * connection ends (the signer is told with NIP-46 `logout` in the background
 * and this browser's client key is discarded).
 */
export function logout(): void {
  forgetRemote();
  setSession(null);
}

/** Sign an event template as the current identity. */
export async function signEvent(template: EventTemplate): Promise<Event> {
  const current = session.value;
  if (!current || current.mode === "readonly") {
    throw new Error("Sign in with a key to do this");
  }
  if (current.mode === "extension") {
    const provider = globalThis.window?.nostr;
    if (!provider) throw new Error("The Nostr extension is not available");
    const event = await provider.signEvent(template);
    if (event.pubkey !== current.pubkey) {
      throw new Error("The extension signed with a different key");
    }
    return event;
  }
  if (current.mode === "remote") {
    return await signRemote(template, current.pubkey);
  }
  const secret = sessionPolicy.allowLocal ? read(SECRET_KEY) : null;
  if (!secret) throw new Error("The stored secret key is missing");
  return finalizeEvent(template, hexToBytes(secret));
}

/**
 * Whether the current identity can encrypt and decrypt (NIP-44), which
 * private messages need: a local key, a signer app, or an extension that
 * offers `nip44`.
 */
export function canEncrypt(): boolean {
  const current = session.value;
  if (!current || current.mode === "readonly") return false;
  if (current.mode === "extension") {
    const nip44 = globalThis.window?.nostr?.nip44;
    return typeof nip44?.encrypt === "function" &&
      typeof nip44?.decrypt === "function";
  }
  return true;
}

/**
 * NIP-44 encryption (`encrypt`) or decryption (`decrypt`) between the
 * current identity and `peer`: for private messages (NIP-17), or for
 * `purpose` ("your bookmarks"), which a signer app shows while it works.
 */
export async function crypt(
  direction: "encrypt" | "decrypt",
  peer: string,
  text: string,
  purpose = "a private message",
): Promise<string> {
  const current = session.value;
  if (!current || current.mode === "readonly") {
    throw new Error("Sign in with a key to do this");
  }
  if (current.mode === "extension") {
    const provider = globalThis.window?.nostr?.nip44;
    if (!provider) {
      throw new Error(
        "Your Nostr extension does not offer NIP-44 encryption, which is " +
          `needed for ${
            purpose === "a private message" ? "private messages" : purpose
          }`,
      );
    }
    return direction === "encrypt"
      ? await provider.encrypt(peer, text)
      : await provider.decrypt(peer, text);
  }
  if (current.mode === "remote") {
    return await cryptRemote(
      direction === "encrypt" ? "nip44_encrypt" : "nip44_decrypt",
      peer,
      text,
      purpose,
    );
  }
  const secret = sessionPolicy.allowLocal ? read(SECRET_KEY) : null;
  if (!secret) throw new Error("The stored secret key is missing");
  const key = nip44.getConversationKey(hexToBytes(secret), peer);
  return direction === "encrypt"
    ? nip44.encrypt(text, key)
    : nip44.decrypt(text, key);
}

const unconfirmed = new UnconfirmedEvents();

/**
 * Sign `template` and publish it to the node's relay. Returns the event.
 *
 * If the last publication was never confirmed (an {@link UnconfirmedError})
 * and this one has the same content, that signed event is sent again instead,
 * so that trying again cannot post the same thing twice (see
 * `unconfirmed.ts` for when that applies).
 */
export async function publish(template: EventTemplate): Promise<Event> {
  const pubkey = session.value?.pubkey;
  const event = (pubkey && unconfirmed.find(pubkey, template)) ||
    await signEvent(template);
  try {
    await publishToRelay(event);
  } catch (error) {
    if (error instanceof UnconfirmedError) unconfirmed.keep(event);
    else unconfirmed.forget(event);
    throw error;
  }
  unconfirmed.confirmed();
  return event;
}
