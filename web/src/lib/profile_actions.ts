/**
 * Which actions the "⋯" (more) menu of somebody else's profile offers, as a
 * pure function of the viewer's state: sending a private message, and muting
 * or unmuting the person, which reads as "Loading…" while the viewer's mute
 * list loads and as a retry when it could not be read. The profile shows the
 * menu only when it has items. Rendering: `components/ProfileHeader.tsx`.
 *
 * @module
 */

/** What the profile knows about the viewer, for {@link profileMenuItems}. */
export interface ProfileMenuState {
  /** Hex pubkey of the signed-in person, read-only sessions included. */
  viewer: string | null;
  /** Whether the viewer can sign (a key, an extension or a signer app). */
  canSign: boolean;
  /** Hex pubkey of the profile. */
  pubkey: string;
  /** How the person is named. */
  name: string;
  /** Whether the viewer mutes them; `undefined` while not loaded. */
  muted: boolean | undefined;
  /** Why the viewer's mute list could not be read, if it could not. */
  muteLoadError?: string;
}

/** One item of the menu, before it is wired to its action. */
export type ProfileMenuItem =
  | { kind: "message"; label: string }
  | {
    kind: "mute";
    label: string;
    /** What a tap does: open the confirmation, or read the list again. */
    action: "confirm" | "retry" | "none";
    disabled: boolean;
    /** A second line under the label (the reason of a failed load). */
    detail?: string;
  };

/** The items of the more menu, in order; empty on the viewer's own profile. */
export function profileMenuItems(state: ProfileMenuState): ProfileMenuItem[] {
  const { viewer, pubkey, name } = state;
  if (!viewer || viewer === pubkey) return [];
  const items: ProfileMenuItem[] = [
    { kind: "message", label: "Send a private message" },
  ];
  if (!state.canSign) return items;
  if (state.muteLoadError !== undefined) {
    items.push({
      kind: "mute",
      label: "Mute list unavailable — try again",
      action: "retry",
      disabled: false,
      detail: state.muteLoadError,
    });
  } else if (state.muted === undefined) {
    items.push({
      kind: "mute",
      label: "Loading…",
      action: "none",
      disabled: true,
    });
  } else {
    items.push({
      kind: "mute",
      label: state.muted ? `Unmute ${name}` : `Mute ${name}`,
      action: "confirm",
      disabled: false,
    });
  }
  return items;
}
