/**
 * On a profile, for a moderator of the node's community: one control per
 * additional role (docs/SITES.md, 2.10.1) that grants the role to the person
 * or withdraws it, shown only when the person is a member of the community.
 *
 * - A private role is granted and withdrawn through the node's API
 *   (`POST`/`DELETE /api/community/roles/<id>/holders`); whether the person
 *   holds it is asked with NIP-98 of the moderator, since nobody else may
 *   know.
 * - A public role is the moderator's own role set (kind 30000 with `d` =
 *   `<community id>-role-<role id>`, `title` = the role's name), read from the
 *   node and rewritten with all its tags kept, as the member control does
 *   (`lib/community.ts`).
 *
 * Contract: docs/SITES.md, 2.10.1 and 2.16 ("In the web client").
 *
 * @module
 */
import { BadgeCheck, BadgePlus } from "lucide-preact";
import { useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import {
  getCommunity,
  getCommunityRole,
  getCommunityRoles,
  grantPrivateRole,
  revokePrivateRole,
} from "../lib/api.ts";
import { isInMemberSet, setMembership } from "../lib/community.ts";
import { useAsync } from "../lib/hooks.ts";
import { status } from "../lib/node.ts";
import { canSign, session } from "../lib/session.ts";
import type { AdditionalRoleInfo } from "../../../src/types.ts";
import { Button } from "./Button.tsx";
import { toast } from "./Toast.tsx";

/** Props of {@link CommunityRoleButtons}. */
export interface CommunityRoleButtonsProps {
  /** Hex pubkey of the person whose profile this is. */
  pubkey: string;
  /** How the person is named in the confirmation toast. */
  name: string;
}

/** The `d` of a moderator's set of a public role. */
export function roleSetId(communityId: string, roleId: string): string {
  return `${communityId}-role-${roleId}`;
}

function moderates(role: string | undefined): boolean {
  return role === "owner" || role === "moderator";
}

/** The controls, or nothing for people who are not moderators. */
export function CommunityRoleButtons(
  { pubkey, name }: CommunityRoleButtonsProps,
) {
  const viewer = canSign.value ? session.value?.pubkey : undefined;
  const address = status.value?.community ?? null;
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string>();
  const state = useAsync(async (signal) => {
    if (!viewer || !address) return null;
    const community = await getCommunity(signal);
    if (!community?.roles?.length) return null;
    if (!moderates(await getCommunityRole(viewer, signal))) return null;
    const person = await getCommunityRoles(pubkey, { signed: true, signal });
    if (person.role === "visitor" || person.role === "pending") return null;
    const listed = new Map<string, boolean>();
    await Promise.all(
      community.roles.filter((r) => r.visibility === "public").map(
        async (role) =>
          listed.set(
            role.id,
            await isInMemberSet(
              viewer,
              roleSetId(community.id, role.id),
              pubkey,
            ),
          ),
      ),
    );
    return { community, held: person.roles, listed };
  }, [viewer, address, pubkey, version]);

  const data = state.data;
  if (!data) return null;
  const { community, held, listed } = data;

  const toggle = async (role: AdditionalRoleInfo, on: boolean) => {
    if (busy) return;
    setBusy(role.id);
    try {
      if (role.visibility === "private") {
        if (on) await revokePrivateRole(role.id, pubkey);
        else await grantPrivateRole(role.id, pubkey);
      } else {
        await setMembership(
          { id: roleSetId(community.id, role.id), name: role.name },
          pubkey,
          !on,
        );
      }
      toast(
        on
          ? `${name} no longer holds the role ${role.name}${
            role.visibility === "public" ? " on your list" : ""
          }.`
          : `${name} now holds the role ${role.name}.`,
        "success",
      );
      setVersion((n) => n + 1);
    } catch (error) {
      toast(explainRefusal(error), "error");
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <>
      {community.roles.map((role) => {
        // A public role is on when the viewer's own set lists the person;
        // another moderator's set may give it too.
        const on = role.visibility === "private"
          ? held.includes(role.id)
          : listed.get(role.id) === true;
        return (
          <Button
            key={role.id}
            class={`member-button${on ? " member-button--on" : ""}`}
            variant="secondary"
            icon={on ? <BadgeCheck size={18} /> : <BadgePlus size={18} />}
            loading={busy === role.id || state.loading}
            onClick={() => toggle(role, on)}
            title={on
              ? `Withdraw the role ${role.name}`
              : held.includes(role.id)
              ? `Holds ${role.name} through another moderator's list. Add to yours.`
              : `Give the role ${role.name}`}
          >
            {on
              ? (
                <>
                  <span class="member-button__on">{role.name}</span>
                  <span class="member-button__off" aria-hidden="true">
                    Withdraw
                  </span>
                </>
              )
              : <>Give {role.name}</>}
          </Button>
        );
      })}
    </>
  );
}
