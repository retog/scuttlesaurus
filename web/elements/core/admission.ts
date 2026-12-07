/**
 * After admission: move the profile a person kept in this browser at sign-up
 * to the node. Contract: `docs/SITES.md`, 2.8 ("The sign-up") and 2.15.
 *
 * On-site, when the viewer is the local key of the sign-up and their role on
 * the page's node is `member`, `moderator` or `owner`, {@link migrateProfile}
 * uploads the kept picture to the node's Blossom and publishes a newer
 * kind 0 with its URL. It runs on every change of the viewer and does
 * nothing once the picture has been moved.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { verifyEvent } from "@nostr/tools/pure";
import { sha256Hex } from "../../src/lib/hash.ts";
import { isSignedUpIdentity, signEvent } from "../../src/lib/session.ts";
import { publishEvent } from "../moderation/member_set.ts";
import { nodeStatus, pageNode, relayOf } from "./node.ts";
import { relaySocket } from "./socket.ts";
import { type MigrateIo, migrateProfile } from "./signup.ts";
import { forgetViewerProfile, onViewer, type Viewer } from "./viewer.ts";

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Upload `blob` to the Blossom server of `node` (BUD-02); its URL. */
export async function uploadToNode(node: string, blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sha256 = sha256Hex(bytes);
  const now = Math.floor(Date.now() / 1000);
  const auth = await signEvent({
    kind: 24242,
    created_at: now,
    content: "Upload profile picture",
    tags: [["t", "upload"], ["x", sha256], ["expiration", String(now + 300)]],
  });
  const response = await fetch(new URL("/upload", node), {
    method: "PUT",
    headers: {
      authorization: `Nostr ${base64(JSON.stringify(auth))}`,
      "content-type": blob.type || "application/octet-stream",
    },
    body: bytes,
  });
  if (!response.ok) {
    const reason = response.headers.get("x-reason") ||
      (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(reason || `Upload failed (HTTP ${response.status})`);
  }
  const descriptor = await response.json() as { url?: string };
  return new URL(descriptor.url ?? `/${sha256}`, node).href;
}

/** Publish `event` to the relay of `node`; rejects on a refusal. */
async function publishToNode(node: string, event: Event): Promise<void> {
  const status = await nodeStatus(node).catch(() => undefined);
  const answer = await publishEvent(relayOf(node, status), event);
  if (!answer.ok) throw new Error(answer.message || "refused by the relay");
}

/** The newest signature-checked kind 0 of `pubkey` on the relay of `node`. */
async function currentProfile(
  node: string,
  pubkey: string,
): Promise<Event | undefined> {
  const status = await nodeStatus(node).catch(() => undefined);
  const events = await relaySocket(relayOf(node, status)).fetch([
    { kinds: [0], authors: [pubkey], limit: 1 },
  ]);
  return events
    .filter((e) => e.kind === 0 && e.pubkey === pubkey && verifyEvent(e))
    .sort((a, b) => b.created_at - a.created_at)[0];
}

/** Whether the node's status says it takes uploads (Blossom). */
async function takesUploads(node: string): Promise<boolean> {
  const status = await nodeStatus(node);
  return (status as { blossom?: { enabled?: boolean } } | undefined)?.blossom
    ?.enabled === true;
}

const NODE_IO: MigrateIo = {
  upload: uploadToNode,
  publish: publishToNode,
  current: currentProfile,
  uploads: takesUploads,
};

function admitted(viewer: Viewer): boolean {
  return viewer.role === "member" || viewer.role === "moderator" ||
    viewer.role === "owner";
}

/** Start moving kept profiles on admission (once, from `main.ts`). */
export function installProfileMigration(io: MigrateIo = NODE_IO): void {
  onViewer((viewer) => {
    const node = pageNode();
    if (!node || !viewer.pubkey || !admitted(viewer)) return;
    if (!isSignedUpIdentity()) return;
    const pubkey = viewer.pubkey;
    migrateProfile(node, io).then((moved) => {
      if (moved) forgetViewerProfile(pubkey);
    }, (error) => {
      console.warn("Could not move the kept profile to the node:", error);
    });
  });
}
