/**
 * On a profile, for a moderator of the node's community: add the person to,
 * or remove them from, the viewer's own member set (kind 30000 with `d` = the
 * community id). The set is read from the node first and all its tags are
 * kept; a missing set is created with `title` = the community's name.
 *
 * The community comes from `GET /api/community` (when `GET /api/status`
 * names one), the viewer's role from `GET /api/community/role/<viewer>`.
 * Everybody else sees nothing.
 *
 * Contract: docs/SITES.md, 2.10 and 2.16 ("In the web client").
 *
 * @module
 */
import { UserCheck, UserPlus } from "lucide-preact";
import { useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import { getCommunity, getCommunityRole } from "../lib/api.ts";
import { isInMemberSet, setMembership } from "../lib/community.ts";
import { useAsync } from "../lib/hooks.ts";
import { status } from "../lib/node.ts";
import { canSign, session } from "../lib/session.ts";
import { Button } from "./Button.tsx";
import { toast } from "./Toast.tsx";

/** Props of {@link CommunityMemberButton}. */
export interface CommunityMemberButtonProps {
  /** Hex pubkey of the person whose profile this is. */
  pubkey: string;
  /** How the person is named in the confirmation toast. */
  name: string;
}

/** Whether a role may change member sets that count. */
function moderates(role: string | undefined): boolean {
  return role === "owner" || role === "moderator";
}

/** The control, or nothing for people who are not moderators. */
export function CommunityMemberButton(
  { pubkey, name }: CommunityMemberButtonProps,
) {
  const viewer = canSign.value ? session.value?.pubkey : undefined;
  const address = status.value?.community ?? null;
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const state = useAsync(async (signal) => {
    if (!viewer || !address || viewer === pubkey) return null;
    const [community, viewerRole] = await Promise.all([
      getCommunity(signal),
      getCommunityRole(viewer, signal),
    ]);
    if (!community || !moderates(viewerRole)) return null;
    const [role, listed] = await Promise.all([
      getCommunityRole(pubkey, signal),
      isInMemberSet(viewer, community.id, pubkey),
    ]);
    return { community, role, listed };
  }, [viewer, address, pubkey, version]);

  const data = state.data;
  if (!data || moderates(data.role)) return null;
  const { community, role, listed } = data;

  const click = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await setMembership(community, pubkey, !listed);
      toast(
        listed
          ? `${name} is no longer on your member list of ${community.name}.`
          : `${name} is now a member of ${community.name}.`,
        "success",
      );
      setVersion((n) => n + 1);
    } catch (error) {
      toast(explainRefusal(error), "error");
    } finally {
      setBusy(false);
    }
  };

  if (listed) {
    return (
      <Button
        class="member-button member-button--on"
        variant="secondary"
        icon={<UserCheck size={18} />}
        loading={busy || state.loading}
        onClick={click}
        title={`Remove from ${community.name}`}
      >
        <span class="member-button__on">Member</span>
        <span class="member-button__off" aria-hidden="true">Remove</span>
      </Button>
    );
  }
  return (
    <Button
      class="member-button"
      variant="secondary"
      icon={<UserPlus size={18} />}
      loading={busy || state.loading}
      onClick={click}
      title={role === "member"
        ? `A member through another moderator's list. Add to your list of ${community.name}.`
        : `Add to ${community.name}`}
    >
      Add to {community.name}
    </Button>
  );
}
