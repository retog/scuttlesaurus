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
 * @module
 */
import type { Event } from "@nostr/tools/core";
import {
  createIdentity,
  localProfile,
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

/** What the sign-up sends. */
export interface SignupInput {
  /** Display name; empty for none. */
  name: string;
  /** A few words for the moderators; empty for none. */
  message: string;
}

/** The outcome of {@link signUp}. */
export interface SignupResult {
  pubkey: string;
  /** `none`: no join request was sent (no node, no community, requests off). */
  request: "pending" | "member" | "none";
}

/** Whether `community` takes join requests. */
export function takesRequests(community: Community | null): boolean {
  return community?.joinRequests === "moderated";
}

/**
 * Sign up: create the key (or, after a failed request, reuse the key created
 * by the previous attempt, `retryKey`), sign the profile and ask to join the
 * community of `node`. Throws with the node's message when the request is
 * refused; the person is signed in with the new key by then.
 */
export async function signUp(
  node: string | null,
  input: SignupInput,
  retryKey?: string,
): Promise<SignupResult> {
  const name = input.name.trim().slice(0, MAX_NAME);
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
  } else {
    const created = createIdentity(
      name ? { profile: { name, display_name: name } } : {},
    );
    pubkey = created.pubkey;
    profile = created.profile;
  }
  if (!node) return { pubkey, request: "none" };
  const community = await nodeCommunity(node).catch(() => null);
  if (!takesRequests(community)) return { pubkey, request: "none" };
  const response = await nodeRequest(node, "/api/community/requests", {
    method: "POST",
    json: profile ? { message, profile } : { message },
    sign: signEvent,
  });
  if (response.status === 202 || response.status === 200) {
    await response.body?.cancel();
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
  throw new Error(text);
}
