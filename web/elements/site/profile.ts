/**
 * `<ss-profile>`: one profile item. Contract: `docs/SITES.md`, 2.7.
 *
 * `pubkey` is `owner` (default), an npub, or `viewer` (state `empty` without
 * a viewer). Fields: `npub`, `name`, `display-name`, `about`, `picture`,
 * `banner`, `website`, `nip05`, `url` (`profile-url` pattern, else the node's
 * web client).
 *
 * @module
 */
import { parsePubkey } from "../../src/lib/nostr.ts";
import { SsElement } from "../core/element.ts";
import { profileItem, profileMarkup } from "../core/fields.ts";
import { nodeStatus } from "../core/node.ts";
import { sparqlFor } from "../core/sparql.ts";
import { getViewer } from "../core/viewer.ts";
import { profilesOf } from "./queries.ts";

/** The element; see the module documentation. */
export class SsProfile extends SsElement {
  static observedAttributes = ["pubkey", "profile-url", "node"];
  static override viewerDependent = true;

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.requireNode();
    const which = (this.getAttribute("pubkey") ?? "owner").trim() || "owner";
    let pubkey: string | null;
    if (which === "owner") {
      pubkey = (await nodeStatus(node)).owner;
      if (!pubkey) throw new Error("This node has no owner yet");
    } else if (which === "viewer") {
      pubkey = getViewer().pubkey;
    } else {
      pubkey = parsePubkey(which);
      if (!pubkey) throw new Error(`Not a valid npub: ${which}`);
    }
    if (!pubkey) {
      this.showItems([]);
      return;
    }
    const [profiles, context] = await Promise.all([
      profilesOf(sparqlFor(node), [pubkey]),
      this.itemContext(node),
    ]);
    if (!isCurrent()) return;
    this.showItems(
      [profileItem(pubkey, profiles.get(pubkey), context)],
      profileMarkup,
    );
  }
}
