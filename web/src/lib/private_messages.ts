/**
 * Private messages (NIP-17): chat messages (kind 14) sealed (kind 13, NIP-59)
 * by the sender and gift wrapped (kind 1059) for each recipient, with NIP-44
 * encryption. Shared by the web client and the element library. Contract:
 * `docs/MESSAGES.md`.
 *
 * The sender's identity only signs and encrypts the seal, so any signer
 * works: the session's (an extension, a signer app or a local key) or a
 * throwaway key held in memory ({@link oneTimeSigner}). Each gift wrap is
 * signed by a fresh key of its own, made here and forgotten.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import {
  finalizeEvent,
  generateSecretKey,
  getEventHash,
  getPublicKey,
  verifyEvent,
} from "@nostr/tools/pure";
import * as nip44 from "@nostr/tools/nip44";

/** Kind of a seal (NIP-59). */
export const SEAL_KIND = 13;
/** Kind of a chat message (NIP-17). */
export const CHAT_KIND = 14;
/** Kind of a gift wrap (NIP-59). */
export const GIFT_WRAP_KIND = 1059;
/** Kind of the list of relays a person reads private messages on (NIP-17). */
export const MESSAGE_RELAYS_KIND = 10050;
/** Seals and gift wraps carry a time up to this far in the past (NIP-59). */
const TWO_DAYS = 2 * 24 * 60 * 60;

/** What sealing and opening messages needs of an identity. */
export interface MessageSigner {
  /** Hex public key. */
  readonly pubkey: string;
  signEvent(template: EventTemplate): Promise<Event>;
  /** NIP-44 v2 between this identity and `peer`. */
  encrypt(peer: string, plaintext: string): Promise<string>;
  decrypt(peer: string, ciphertext: string): Promise<string>;
}

/** An unsigned chat message (NIP-17 kind 14), with its id. */
export interface Rumor {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

/** An opened gift wrap: the message and who sealed it. */
export interface OpenedMessage {
  /** The id of the gift wrap it came in. */
  wrapId: string;
  rumor: Rumor;
  /** The pubkey that signed the seal: the sender, proven. */
  sender: string;
}

/** A signer for a key held in memory, such as a one-time sender. */
export function keySigner(secret: Uint8Array): MessageSigner {
  const pubkey = getPublicKey(secret);
  return {
    pubkey,
    signEvent: (template) => Promise.resolve(finalizeEvent(template, secret)),
    encrypt: (peer, text) =>
      Promise.resolve(
        nip44.encrypt(text, nip44.getConversationKey(secret, peer)),
      ),
    decrypt: (peer, text) =>
      Promise.resolve(
        nip44.decrypt(text, nip44.getConversationKey(secret, peer)),
      ),
  };
}

/**
 * A signer with a fresh key that is never stored: an anonymous sender. The
 * recipient cannot answer it.
 */
export function oneTimeSigner(): MessageSigner {
  return keySigner(generateSecretKey());
}

/** Unix seconds now, minus up to two days at random (NIP-59). */
export function randomPast(now = Math.floor(Date.now() / 1000)): number {
  const random = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
  return now - Math.floor(random * TWO_DAYS);
}

/** Options of {@link createRumor}. */
export interface RumorOptions {
  /** NIP-17 `subject`: the title of the conversation. */
  subject?: string;
  /** Further tags, such as `["r", <page>]`. */
  tags?: string[][];
  createdAt?: number;
}

/**
 * A chat message from `sender` to `recipients` (NIP-17 kind 14): one `p`
 * tag per recipient, the subject and the extra tags.
 */
export function createRumor(
  sender: string,
  recipients: readonly string[],
  content: string,
  options: RumorOptions = {},
): Rumor {
  const tags = [...new Set(recipients)].map((p) => ["p", p]);
  if (options.subject) tags.push(["subject", options.subject]);
  tags.push(...(options.tags ?? []));
  const unsigned = {
    pubkey: sender,
    created_at: options.createdAt ?? Math.floor(Date.now() / 1000),
    kind: CHAT_KIND,
    tags,
    content,
  };
  return { ...unsigned, id: getEventHash(unsigned) };
}

/**
 * Prepares a gift wrap template before it is signed, as `pubkey` (the
 * throwaway key): proof of work (NIP-13), for example.
 */
export type WrapPreparer = (
  template: EventTemplate,
  pubkey: string,
) => Promise<EventTemplate>;

/**
 * Seals `rumor` with `signer` for `recipient` and wraps the seal in a gift
 * wrap signed by a fresh key (NIP-59).
 */
export async function sealAndWrap(
  rumor: Rumor,
  signer: MessageSigner,
  recipient: string,
  prepare?: WrapPreparer,
): Promise<Event> {
  const seal = await signer.signEvent({
    kind: SEAL_KIND,
    created_at: randomPast(),
    tags: [],
    content: await signer.encrypt(recipient, JSON.stringify(rumor)),
  });
  if (seal.pubkey !== signer.pubkey) {
    throw new Error("The seal was signed with a different key");
  }
  const wrapKey = generateSecretKey();
  let template: EventTemplate = {
    kind: GIFT_WRAP_KIND,
    created_at: randomPast(),
    tags: [["p", recipient]],
    content: nip44.encrypt(
      JSON.stringify(seal),
      nip44.getConversationKey(wrapKey, recipient),
    ),
  };
  if (prepare) template = await prepare(template, getPublicKey(wrapKey));
  return finalizeEvent(template, wrapKey);
}

/** One gift wrap of a message and whom it is for. */
export interface AddressedWrap {
  recipient: string;
  wrap: Event;
}

/**
 * The gift wraps of a message: one per recipient and, with `copyToSelf`, one
 * for the sender, so that their other devices show what they sent (NIP-17).
 */
export async function wrapMessage(
  signer: MessageSigner,
  rumor: Rumor,
  options: { copyToSelf?: boolean; prepare?: WrapPreparer } = {},
): Promise<AddressedWrap[]> {
  const recipients = rumor.tags.filter((t) => t[0] === "p").map((t) => t[1]);
  const targets = [...new Set(recipients)];
  if (options.copyToSelf && !targets.includes(signer.pubkey)) {
    targets.push(signer.pubkey);
  }
  const wraps: AddressedWrap[] = [];
  // One after another: a signer app is asked once per seal.
  for (const recipient of targets) {
    wraps.push({
      recipient,
      wrap: await sealAndWrap(rumor, signer, recipient, options.prepare),
    });
  }
  return wraps;
}

/**
 * The step at which opening a gift wrap failed:
 * - `not-a-wrap`: the event is not of kind 1059;
 * - `decrypt-seal`: the gift wrap could not be decrypted (not for this key,
 *   damaged, or the signer did not do it);
 * - `seal`: the seal is not JSON, not an event, or not validly signed;
 * - `decrypt-message`: the seal decrypted, the message inside did not;
 * - `message`: the message is not JSON, or does not claim the seal's author.
 */
export type OpenStep =
  | "not-a-wrap"
  | "decrypt-seal"
  | "seal"
  | "decrypt-message"
  | "message";

/**
 * Why a gift wrap could not be opened. `cause` is what the signer threw when
 * the step was a decryption, so that a caller can tell a signer that did not
 * answer from a gift wrap that cannot be decrypted.
 */
export class OpenError extends Error {
  constructor(
    readonly step: OpenStep,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "OpenError";
  }
}

function parseJson(
  text: string,
  what: string,
  step: OpenStep,
): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new OpenError(step, `The ${what} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new OpenError(step, `The ${what} is not an event`);
  }
  return value as Record<string, unknown>;
}

async function decryptStep(
  signer: MessageSigner,
  peer: string,
  ciphertext: string,
  step: "decrypt-seal" | "decrypt-message",
): Promise<string> {
  try {
    return await signer.decrypt(peer, ciphertext);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new OpenError(
      step,
      `${
        step === "decrypt-seal" ? "The gift wrap" : "The message in the seal"
      } could not be decrypted: ${reason}`,
      { cause: error },
    );
  }
}

/**
 * Opens a gift wrap addressed to `signer` (NIP-59): decrypts the seal,
 * verifies its signature, decrypts the message and checks that the message
 * claims the seal's author, so that nobody can put words in another's mouth.
 * Throws an {@link OpenError} naming the step when any of that fails.
 */
export async function openGiftWrap(
  wrap: Event,
  signer: MessageSigner,
): Promise<OpenedMessage> {
  if (wrap.kind !== GIFT_WRAP_KIND) {
    throw new OpenError("not-a-wrap", "Not a gift wrap");
  }
  const seal = parseJson(
    await decryptStep(signer, wrap.pubkey, wrap.content, "decrypt-seal"),
    "seal",
    "seal",
  ) as unknown as Event;
  if (seal.kind !== SEAL_KIND || !verifyEvent(seal)) {
    throw new OpenError("seal", "The seal is not validly signed");
  }
  const rumor = parseJson(
    await decryptStep(signer, seal.pubkey, seal.content, "decrypt-message"),
    "message",
    "message",
  );
  if (
    rumor.pubkey !== seal.pubkey || typeof rumor.content !== "string" ||
    typeof rumor.created_at !== "number" || typeof rumor.kind !== "number" ||
    !Array.isArray(rumor.tags) ||
    !rumor.tags.every((t) =>
      Array.isArray(t) && t.every((s) => typeof s === "string")
    )
  ) {
    throw new OpenError(
      "message",
      "The message does not come from the seal's author",
    );
  }
  const unsigned = {
    pubkey: rumor.pubkey as string,
    created_at: rumor.created_at as number,
    kind: rumor.kind as number,
    tags: rumor.tags as string[][],
    content: rumor.content as string,
  };
  return {
    wrapId: wrap.id,
    rumor: { ...unsigned, id: getEventHash(unsigned) },
    sender: seal.pubkey,
  };
}

/**
 * The participants of a message's conversation besides `me`, sorted: its
 * author and its `p` tags (NIP-17 chat rooms). A note to oneself is `[me]`.
 */
export function roomOf(rumor: Rumor, me: string): string[] {
  const everyone = new Set<string>([rumor.pubkey]);
  for (const tag of rumor.tags) {
    if (tag[0] === "p" && /^[0-9a-f]{64}$/.test(tag[1] ?? "")) {
      everyone.add(tag[1]);
    }
  }
  everyone.delete(me);
  return everyone.size === 0 ? [me] : [...everyone].sort();
}

/** The `subject` of a message, if it has one. */
export function subjectOf(rumor: Rumor): string | undefined {
  return rumor.tags.find((t) => t[0] === "subject")?.[1] || undefined;
}

/** The relays of a kind 10050 list, in order, without duplicates. */
export function messageRelaysOf(list: Event | undefined): string[] {
  if (!list) return [];
  return [
    ...new Set(
      list.tags.filter((t) => t[0] === "relay" && t[1]).map((t) => t[1]),
    ),
  ];
}

/**
 * Whether a message reached somebody: one of `wraps` (the gift wraps for the
 * others, or for a note to oneself its copy) was not among the `failed`.
 */
export function reachedAny(
  wraps: readonly { recipient: string }[],
  failed: readonly { recipient: string }[],
): boolean {
  return wraps.some((w) => !failed.some((f) => f.recipient === w.recipient));
}
