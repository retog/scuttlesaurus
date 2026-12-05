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
 * Roles (2.10): items also have `roles`, the ids of the roles the member
 * carries separated by spaces, and `role-names`, their names separated by
 * `, `. The built-in role comes first, as `moderator` ("Moderator"), for the
 * owner and the moderators; then the configured roles in their order. The
 * holders of public roles come from the role sets in the graph;
 * those of private roles only from `GET /api/community/roles/<id>/holders`,
 * which answers moderators alone, so for anybody else private roles are
 * absent from the items. `holds` (one or more role ids separated by spaces)
 * restricts the list to holders of any of them (`moderator` included); when
 * it names a private role
 * and the viewer is not a moderator, the element is `inactive`.
 *
 * @module
 */
import { SsElement } from "../core/element.ts";
import { profileItem, profileMarkup } from "../core/fields.ts";
import { type Community, nodeCommunity, nodeStatus } from "../core/node.ts";
import { sparqlFor } from "../core/sparql.ts";
import type { SparqlClient } from "../core/sparql.ts";
import type { Item } from "../core/bind.ts";
import { getViewer } from "../core/viewer.ts";
import { isModeratorRole } from "../moderation/actions.ts";
import { roleHolders } from "../moderation/api.ts";
import {
  type Member,
  membersOf,
  profilesOf,
  roleSetHolders,
} from "./queries.ts";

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

/** The id of the built-in role in `roles` and `holds` (2.10). */
export const MODERATOR = "moderator";

/**
 * The holders of each configured role the viewer may see, by role id: public
 * roles from the graph, private ones from the node's API for moderators.
 * Only `members` count (2.10).
 */
export async function visibleHolders(
  client: SparqlClient,
  node: string,
  community: Community,
  members: readonly Member[],
  moderator: boolean,
  fetchHolders: typeof roleHolders = roleHolders,
): Promise<Map<string, Set<string>>> {
  const roles = community.roles ?? [];
  const moderators = members
    .filter((m) => m.role !== "member")
    .map((m) => m.pubkey);
  const publicIds = roles.filter((r) => r.visibility === "public").map((r) =>
    r.id
  );
  const privateIds = moderator
    ? roles.filter((r) => r.visibility === "private").map((r) => r.id)
    : [];
  const [fromSets, ...granted] = await Promise.all([
    roleSetHolders(client, community.id, publicIds, moderators),
    ...privateIds.map((id) => fetchHolders(node, id)),
  ]);
  const isMember = new Set(members.map((m) => m.pubkey));
  const holders = new Map<string, Set<string>>();
  for (const role of roles) {
    const listed = fromSets.get(role.id) ??
      new Set(
        (granted[privateIds.indexOf(role.id)] ?? [])
          .filter((h) => h.active).map((h) => h.pubkey),
      );
    if (role.visibility === "private" && !privateIds.includes(role.id)) {
      continue;
    }
    holders.set(role.id, new Set([...listed].filter((p) => isMember.has(p))));
  }
  return holders;
}

/** The element; see the module documentation. */
export class SsMembers extends SsElement {
  static observedAttributes = ["role", "holds", "profile-url", "node"];
  static override viewerDependent = true;

  protected async load(isCurrent: () => boolean): Promise<void> {
    const node = this.requireNode();
    const status = await nodeStatus(node);
    if (!status.owner) throw new Error("This node has no owner yet");
    const client = sparqlFor(node);
    const community = await nodeCommunity(node);
    let members = await membersOf(client, status.owner, community);
    const holds = (this.getAttribute("holds") ?? "").split(/\s+/).filter(
      Boolean,
    );
    const moderator = isModeratorRole(getViewer().role) &&
      getViewer().canSign;
    const hidden =
      holds.some((id) =>
        community?.roles?.some((r) => r.id === id && r.visibility === "private")
      ) && !moderator;
    if (hidden) {
      if (!isCurrent()) return;
      this.renderer.clear();
      this.hidden = true;
      this.setState("inactive");
      return;
    }
    this.hidden = false;
    const holders = community && (community.roles?.length ?? 0) > 0
      ? await visibleHolders(client, node, community, members, moderator)
      : new Map<string, Set<string>>();
    const roles = (this.getAttribute("role") ?? "").split(/\s+/).filter(
      Boolean,
    );
    if (roles.length > 0) {
      members = members.filter((m) => roles.includes(m.role));
    }
    if (holds.length > 0) {
      members = members.filter((m) =>
        holds.some((id) =>
          id === MODERATOR
            ? m.role !== "member"
            : holders.get(id)?.has(m.pubkey)
        )
      );
    }
    const [profiles, context] = await Promise.all([
      profilesOf(client, members.map((m) => m.pubkey)),
      this.itemContext(node),
    ]);
    if (!isCurrent()) return;
    const names = new Map([
      [MODERATOR, "Moderator"],
      ...(community?.roles ?? []).map((r) => [r.id, r.name] as const),
    ]);
    const items = members.map((member) => {
      const held = [
        ...(member.role === "member" ? [] : [MODERATOR]),
        ...[...holders].filter(([, set]) => set.has(member.pubkey))
          .map(([id]) => id),
      ];
      return {
        ...profileItem(member.pubkey, profiles.get(member.pubkey), context),
        role: member.role,
        roles: held.length > 0 ? held.join(" ") : undefined,
        "role-names": held.length > 0
          ? held.map((id) => names.get(id) ?? id).join(", ")
          : undefined,
      };
    });
    this.showItems(sortMembers(items, context.lang), (item, doc) => {
      const markup = profileMarkup(item, doc);
      markup.setAttribute("data-ss-role", item.role ?? "member");
      if (item.roles) markup.setAttribute("data-ss-roles", item.roles);
      return markup;
    });
  }
}
