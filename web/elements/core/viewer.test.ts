/// <reference lib="deno.ns" />
import "../testing/install.ts";
// Before session.ts, as in main.ts.
import "./policy.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { toNpub } from "../../src/lib/nostr.ts";
import { sessionPolicy } from "../../src/lib/session_policy.ts";
import {
  createIdentity,
  localKeysAllowed,
  loginReadOnly,
  loginWithSecretKey,
  logout,
} from "../../src/lib/session.ts";
import { ON_SITE } from "./policy.ts";
import { getViewer, onViewer, viewerRoleOf } from "./viewer.ts";

const PUBKEY = "c".repeat(64);

Deno.test("off-site: own storage keys, no key kept in the browser", () => {
  assertEquals(ON_SITE, false);
  assertEquals(sessionPolicy.prefix, "ss-");
  assertEquals(localKeysAllowed(), false);
  assertThrows(() => loginWithSecretKey("f".repeat(64)));
  assertThrows(() => createIdentity());
  for (let i = 0; i < localStorage.length; i++) {
    assertEquals(localStorage.key(i)?.includes("secretKey"), false);
  }
});

Deno.test("roles: pending counts as visitor", () => {
  assertEquals(viewerRoleOf("owner"), { role: "owner", pending: false });
  assertEquals(viewerRoleOf("pending"), { role: "visitor", pending: true });
  assertEquals(viewerRoleOf(undefined), { role: "visitor", pending: false });
});

Deno.test("viewer: data-ss-viewer and ss-viewer follow the session; without a node a viewer is a visitor", async () => {
  const seen: unknown[] = [];
  const listener = (e: Event) => seen.push((e as CustomEvent).detail);
  document.addEventListener("ss-viewer", listener);
  const calls: string[] = [];
  const off = onViewer((v) => calls.push(v.role));
  try {
    assertEquals(getViewer().role, "anonymous");
    loginReadOnly(toNpub(PUBKEY));
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(getViewer().pubkey, PUBKEY);
    assertEquals(getViewer().canSign, false);
    assertEquals(localStorage.getItem("ss-session")?.includes(PUBKEY), true);
    assertEquals(
      document.documentElement.getAttribute("data-ss-viewer"),
      "visitor",
    );
    logout();
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(
      document.documentElement.getAttribute("data-ss-viewer"),
      "anonymous",
    );
    assertEquals(seen, [
      { pubkey: PUBKEY, role: "visitor" },
      { pubkey: null, role: "anonymous" },
    ]);
    assertEquals(calls.at(-1), "anonymous");
  } finally {
    off();
    document.removeEventListener("ss-viewer", listener);
    logout();
  }
});
