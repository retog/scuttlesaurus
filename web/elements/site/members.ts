/**
 * `<ss-members>`: the members of the node's community. Contract:
 * `docs/SITES.md`, 2.7, with the member rules of 2.10 and the queries of
 * 2.18.
 *
 * The moderators come from `GET /api/community`, the listed members from the
 * member sets in the graph; pubkeys on the owner's mute list are left out.
 * Without a community the owner is the only member. One item per member with
 * the profile fields and `role` (`owner`, `moderator`, `member`); the owner
 * first, then the moderators, then the members, each by name. `role`
 * (one or more roles separated by spaces) restricts the list.
 *
 * @module
 */
import { SsElement } from "../core/element.ts";
import { profileItem, profileMarkup } from "../core/fields.ts";
import { nodeCommunity, nodeStatus } from "../core/node.ts";
import { sparqlFor } from "../core/sparql.ts";
import type { Item } from "../core/bind.ts";
import { type Member, membersOf, profilesOf } from "./queries.ts";

const RANK: Record<Member["role"], number> = {
  owner: 0,
  moderator: 1,
  member: 2,
};

/** Sort member items: by role (owner, moderators, members), then by name. */
export function sortMembers(items: Item[], lang?: string): Item[] {
  const collator = new Intl.Collator(lang, { sensitivity: "base" });
  return items.sort((a, b) =>
    (RANK[a.role as Member["role"]] ?? 3) -
      (RANK[b.role as Member["role"]] ?? 3) ||
    collator.compare(a["display-name"] ?? "", b["display-name"] ?? "")
  );
}

/** The element; see the module documentation. */
export class SsMembers extends SsElement {
  static observedAttributes = ["role", "profile-url", "node"];

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.requireNode();
    const status = await nodeStatus(node);
    if (!status.owner) throw new Error("This node has no owner yet");
    const client = sparqlFor(node);
    const community = await nodeCommunity(node);
    let members = await membersOf(client, status.owner, community);
    const roles = (this.getAttribute("role") ?? "").split(/\s+/).filter(
      Boolean,
    );
    if (roles.length > 0) {
      members = members.filter((m) => roles.includes(m.role));
    }
    const [profiles, context] = await Promise.all([
      profilesOf(client, members.map((m) => m.pubkey)),
      this.itemContext(node),
    ]);
    if (!isCurrent()) return;
    const items = members.map((member) => ({
      ...profileItem(member.pubkey, profiles.get(member.pubkey), context),
      role: member.role,
    }));
    this.showItems(sortMembers(items, context.lang), (item, doc) => {
      const markup = profileMarkup(item, doc);
      markup.setAttribute("data-ss-role", item.role ?? "member");
      return markup;
    });
  }
}
