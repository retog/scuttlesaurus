/**
 * The moderation endpoints of the node's API, as the library calls them.
 * Contract: `docs/SITES.md`, 2.15 (paths, bodies, answers) and 2.11 (the log
 * entry).
 *
 * Every call is NIP-98 signed by the viewer (`core/nip98.ts`); a refused
 * call throws a `NodeCallError` with the node's message.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { nodeCall, type NodeRequestOptions } from "../core/nip98.ts";

/** A held comment (`GET /api/discussions/pending`). */
export interface HeldComment {
  event: Event;
  receivedAt: number;
}

/** A join request (`GET /api/community/requests`). */
export interface JoinRequest {
  pubkey: string;
  message: string;
  receivedAt: number;
  /** The requester's profile (kind 0) sent with the request, if any. */
  profile?: Event;
}

/** A moderation log entry (2.11). */
export interface LogEntry {
  at: number;
  action: "admit" | "reject" | "remove" | "restore" | "reject-request";
  target: string;
  moderator: string;
  authorization?: Event;
  body?: string | null;
}

/** What `GET /api/discussions/status/<id>` answers. */
export type CommentStatus = "published" | "pending" | "removed" | "unknown";

type Sign = NodeRequestOptions["sign"];

/** Held comments, for moderators. */
export async function pendingComments(
  node: string,
  sign?: Sign,
): Promise<HeldComment[]> {
  const answer = await nodeCall<{ comments?: HeldComment[] }>(
    node,
    "/api/discussions/pending",
    { sign },
  );
  return answer?.comments ?? [];
}

/** Pending join requests, for moderators; none without a community (404). */
export async function joinRequests(
  node: string,
  sign?: Sign,
): Promise<JoinRequest[]> {
  try {
    const answer = await nodeCall<{ requests?: JoinRequest[] }>(
      node,
      "/api/community/requests",
      { sign },
    );
    return answer?.requests ?? [];
  } catch (error) {
    if ((error as { status?: number }).status === 404) return [];
    throw error;
  }
}

/** The newest log entries, for moderators. */
export async function moderationLog(
  node: string,
  options: { limit?: number; before?: number; sign?: Sign } = {},
): Promise<LogEntry[]> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.before !== undefined) query.set("before", String(options.before));
  const search = query.size > 0 ? `?${query}` : "";
  const answer = await nodeCall<{ entries?: LogEntry[] }>(
    node,
    `/api/discussions/log${search}`,
    { sign: options.sign },
  );
  return answer?.entries ?? [];
}

/** Admit a comment, given as the full signed event. */
export async function admitComment(
  node: string,
  event: Event,
  sign?: Sign,
): Promise<void> {
  await nodeCall(node, "/api/discussions/admit", {
    method: "POST",
    json: { event },
    sign,
  });
}

/** Reject a held comment. */
export async function rejectComment(
  node: string,
  id: string,
  sign?: Sign,
): Promise<void> {
  await nodeCall(node, "/api/discussions/reject", {
    method: "POST",
    json: { id },
    sign,
  });
}

/** Remove a stored comment of a hosted discussion. */
export async function removeComment(
  node: string,
  id: string,
  sign?: Sign,
): Promise<void> {
  await nodeCall(node, "/api/discussions/remove", {
    method: "POST",
    json: { id },
    sign,
  });
}

/** Restore a removed comment. */
export async function restoreComment(
  node: string,
  id: string,
  sign?: Sign,
): Promise<void> {
  await nodeCall(node, "/api/discussions/restore", {
    method: "POST",
    json: { id },
    sign,
  });
}

/** Reject a join request. */
export async function rejectJoinRequest(
  node: string,
  pubkey: string,
  sign?: Sign,
): Promise<void> {
  await nodeCall(node, `/api/community/requests/${pubkey}`, {
    method: "DELETE",
    sign,
  });
}

/** The status of a comment on the node (no authorization). */
export async function commentStatus(
  node: string,
  id: string,
): Promise<CommentStatus> {
  const response = await fetch(`${node}/api/discussions/status/${id}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    // Read to the end: cancelling shows a successful call as aborted.
    await response.arrayBuffer().catch(() => undefined);
    return "unknown";
  }
  const answer = await response.json() as { status?: CommentStatus };
  return answer.status ?? "unknown";
}
