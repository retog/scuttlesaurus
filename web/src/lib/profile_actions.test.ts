/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { profileMenuItems, type ProfileMenuState } from "./profile_actions.ts";

const ME = "a".repeat(64);
const THEM = "b".repeat(64);

const state = (over: Partial<ProfileMenuState>): ProfileMenuState => ({
  viewer: ME,
  canSign: true,
  pubkey: THEM,
  name: "Kim",
  muted: false,
  ...over,
});

Deno.test("profileMenuItems: nothing when signed out or on one's own profile", () => {
  assertEquals(profileMenuItems(state({ viewer: null, canSign: false })), []);
  assertEquals(profileMenuItems(state({ pubkey: ME })), []);
});

Deno.test("profileMenuItems: read-only sessions get the message item only", () => {
  assertEquals(profileMenuItems(state({ canSign: false })), [
    { kind: "message", label: "Send a private message" },
  ]);
});

Deno.test("profileMenuItems: mute and unmute, by the loaded state", () => {
  assertEquals(profileMenuItems(state({ muted: false }))[1], {
    kind: "mute",
    label: "Mute Kim",
    action: "confirm",
    disabled: false,
  });
  assertEquals(profileMenuItems(state({ muted: true }))[1], {
    kind: "mute",
    label: "Unmute Kim",
    action: "confirm",
    disabled: false,
  });
});

Deno.test("profileMenuItems: loading is disabled, a failed load retries", () => {
  assertEquals(profileMenuItems(state({ muted: undefined }))[1], {
    kind: "mute",
    label: "Loading…",
    action: "none",
    disabled: true,
  });
  assertEquals(
    profileMenuItems(
      state({ muted: undefined, muteLoadError: "Relay did not answer" }),
    )[1],
    {
      kind: "mute",
      label: "Mute list unavailable — try again",
      action: "retry",
      disabled: false,
      detail: "Relay did not answer",
    },
  );
});
