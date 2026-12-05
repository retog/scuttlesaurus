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

/**
 * A join request (`GET /api/community/requests`), or with `role` a request
 * for that additional role.
 */
export interface JoinRequest {
  pubkey: string;
  role?: string;
  message: string;
  receivedAt: number;
}

/** A moderation log entry (2.11). */
export interface LogEntry {
  at: number;
  action:
    | "admit"
    | "reject"
    | "remove"
    | "restore"
    | "reject-request"
    | "grant-role"
    | "revoke-role";
  target: string;
  moderator: string;
  /** The role of a role request, grant or revocation. */
  role?: string;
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

/** Reject a join request, or with `role` the request for that role. */
export async function rejectJoinRequest(
  node: string,
  pubkey: string,
  sign?: Sign,
  role?: string,
): Promise<void> {
  const query = role === undefined ? "" : `?${new URLSearchParams({ role })}`;
  await nodeCall(node, `/api/community/requests/${pubkey}${query}`, {
    method: "DELETE",
    sign,
  });
}

/** A grant of a private role, or a holder of a public one. */
export interface RoleHolder {
  pubkey: string;
  /** Whether the grant counts now (the holder is a member, not muted). */
  active: boolean;
  grantedAt?: number;
}

/** The holders of a role, for moderators (`GET …/roles/<id>/holders`). */
export async function roleHolders(
  node: string,
  role: string,
  sign?: Sign,
): Promise<RoleHolder[]> {
  const answer = await nodeCall<{ holders?: RoleHolder[] }>(
    node,
    `/api/community/roles/${encodeURIComponent(role)}/holders`,
    { sign },
  );
  return answer?.holders ?? [];
}

/** Grant a private role to a member (2.10.1). */
export async function grantRole(
  node: string,
  role: string,
  pubkey: string,
  sign?: Sign,
): Promise<void> {
  await nodeCall(
    node,
    `/api/community/roles/${encodeURIComponent(role)}/holders`,
    { method: "POST", json: { pubkey }, sign },
  );
}

/** Withdraw a grant of a private role. */
export async function revokeRole(
  node: string,
  role: string,
  pubkey: string,
  sign?: Sign,
): Promise<void> {
  await nodeCall(
    node,
    `/api/community/roles/${encodeURIComponent(role)}/holders/${pubkey}`,
    { method: "DELETE", sign },
  );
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
