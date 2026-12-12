/**
 * The two ways to share a note or an article: its Nostr identifier, which any
 * Nostr client can open (`nevent1…` / `naddr1…`, with this node's relay as a
 * hint), and the address of the entity on this Scuttlesaurus node
 * (`https://node/n/nevent1…`, `https://node/app/a/naddr1…` next to a site).
 *
 * @module
 */
import {
  articlePath,
  decodeNip19,
  notePath,
  toNaddr,
  toNevent,
} from "./nostr.ts";
import { withBase } from "./base_path.ts";

/** What can be shared: a note (any regular event) or an article address. */
export type Shareable =
  | { type: "note"; id: string; author: string; kind?: number }
  | { type: "article"; naddr: string };

/** The identifier and the node address of a {@link Shareable}. */
export interface ShareLinks {
  /** `nevent1…` or `naddr1…`, with the relay hint when one is given. */
  id: string;
  /** The same as a NIP-21 URI: `nostr:nevent1…`. */
  uri: string;
  /** The entity's page on this node, absolute. */
  url: string;
}

/**
 * The links of `target`. `origin` and `base` are those of the page
 * (`location.origin`, the client's base path); `relay` is the node's public
 * relay URL, added to the identifier as a hint where to find the entity.
 */
export function shareLinks(
  target: Shareable,
  origin: string,
  base: string,
  relay?: string,
): ShareLinks {
  const relays = relay ? [relay] : undefined;
  let id: string;
  let path: string;
  if (target.type === "note") {
    id = toNevent(target.id, {
      author: target.author,
      relays,
      kind: target.kind,
    });
    path = notePath(target.id, target.author);
  } else {
    const decoded = decodeNip19(target.naddr);
    id = decoded?.type === "naddr"
      ? toNaddr(decoded.kind, decoded.pubkey, decoded.identifier, relays)
      : target.naddr;
    // The page address stays without the hint: the node has the article.
    path = articlePath(target.naddr);
  }
  return {
    id,
    uri: `nostr:${id}`,
    url: new URL(withBase(base, path), origin).href,
  };
}
