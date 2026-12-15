/**
 * Typed client for the node's HTTP API (`/api/*`, see ARCHITECTURE.md
 * "Node API"). The shapes are the server's: `src/http/status.ts` and
 * `src/http/api.ts`. Owner-only endpoints are authorized with NIP-98.
 *
 * @module
 */
import type {
  BlobFilterStatus,
  CommunityConfig,
  CommunityInfo,
  ConfigPatch,
  DiscussionsConfig,
  Lane,
  ReplicationConfig,
  ReplicationStatus,
  StoreStats,
} from "../../../src/types.ts";
import { getAuthorization } from "./auth.ts";

export type {
  BlobFilterStatus,
  CommunityConfig,
  CommunityInfo,
  ConfigPatch,
  DiscussionsConfig,
  Lane,
  ReplicationConfig,
  ReplicationStatus,
  StoreStats,
};

/** Response of `GET /api/status` and of `POST /api/setup`. */
export interface NodeStatus {
  name: string;
  description: string;
  version: string;
  /** Hex public key of the owner, or `null` before first-run setup. */
  owner: string | null;
  setupRequired: boolean;
  /** The node's relay URL (`ws[s]://host/`). */
  relayUrl: string;
  /** The external base URL the node is reached at. */
  publicUrl: string;
  /** Configured replication depth, in follow hops. */
  hops: number;
  publicSparql: boolean;
  blossom: { enabled: boolean; maxBlobSize: number };
  stats: StoreStats;
  /** Number of authors at each distance from the owner; index = distance. */
  authorsByHop: number[];
  replication: ReplicationStatus;
  /** Number of open client connections to the relay. */
  connections: number;
  /** Whether the node serves a site at `/` (the client is then at `/app/`). */
  site: boolean;
  /**
   * The community address `34550:<owner hex>:<id>`, or `null` when the node
   * has no community (docs/SITES.md, 2.2).
   */
  community: string | null;
  /** Hosted discussions: origins (the node's own first) and visitor lane. */
  discussions: { origins: string[]; visitors: Lane };
  /**
   * Private messages (docs/MESSAGES.md); absent on a node that predates
   * them.
   */
  messages?: { enabled: boolean; powBits: number };
  /**
   * Opaque blob notes refused since the node started; absent on a node that
   * predates the blob filter.
   */
  blobFilter?: BlobFilterStatus;
}

/** Response of `GET /api/graph`. */
export interface NodeGraph {
  /** Hex public key of the owner, or `null`. */
  owner: string | null;
  hops: number;
  /** Follow-hop distance from the owner, by hex pubkey. */
  distances: Record<string, number>;
  /** Authors the owner pinned (`replication.pinned`); absent on older nodes. */
  pinned?: string[];
  /**
   * Candidates that kept authors' mutes held out: how many, and those with
   * the most mutes. Absent on older nodes.
   */
  heldOut?: {
    count: number;
    top: { pubkey: string; follows: number; mutes: number; net: number }[];
  };
}

/** The changeable settings, as `GET` and `PUT /api/config` return them. */
export interface NodeSettings {
  owner: string | null;
  name: string;
  description: string;
  publicUrl: string | null;
  replication: ReplicationConfig;
  /** Absent on a node that predates hosted discussions. */
  discussions?: DiscussionsConfig;
  /** `id` is `null` (or absent) without a community. */
  community?: Omit<CommunityConfig, "id"> & { id?: string | null };
  /** Absent on a node that predates private messages. */
  messages?: { enabled: boolean; powBits: number };
}

/** Response of `GET /api/config` and of `PUT /api/config`. */
export interface ConfigResponse {
  settings: NodeSettings;
  /** Dotted paths (such as `replication.hops`) set by environment variables. */
  locked: string[];
}

/** An error response from the node, or a failure to reach it (status 0). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * The dotted setting a server validation message is about, e.g.
 * `replication.hops` for `Invalid setting replication.hops 9: …`, or the
 * setting named in `Cannot change name (RELAY_NAME): …`. `undefined` when the
 * message names none.
 */
export function settingOfError(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const match = /^Invalid setting ([\w.]+)/.exec(error.message) ??
    /^Cannot change ([\w.]+)/.exec(error.message);
  return match?.[1];
}

async function request<T>(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json" };
  const text = init.body === undefined ? undefined : JSON.stringify(init.body);
  if (text !== undefined) headers["content-type"] = "application/json";
  if (init.auth) {
    const authorization = await getAuthorization(path, method, text);
    if (!authorization) throw new ApiError("Sign in with a key first", 401);
    headers.authorization = authorization;
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: text,
      signal: init.signal,
    });
  } catch (error) {
    throw new ApiError(`Node unreachable: ${(error as Error).message}`, 0);
  }
  const answer = await response.text();
  let json: unknown;
  try {
    json = answer ? JSON.parse(answer) : undefined;
  } catch {
    throw new ApiError(
      response.ok
        ? "The node returned something unexpected"
        : `HTTP ${response.status}`,
      response.status,
    );
  }
  if (!response.ok) {
    const message = (json as { error?: string } | undefined)?.error;
    throw new ApiError(message ?? `HTTP ${response.status}`, response.status);
  }
  return json as T;
}

/** `GET /api/status`. */
export function getStatus(): Promise<NodeStatus> {
  return request("/api/status");
}

/** `GET /api/graph`. */
export function getGraph(): Promise<NodeGraph> {
  return request("/api/graph");
}

/**
 * `POST /api/setup`: make `owner` (npub or hex) the owner. Works once; a second
 * attempt is a 409. Resolves with the status after setup.
 */
export function setup(owner: string): Promise<NodeStatus> {
  return request("/api/setup", { method: "POST", body: { owner } });
}

/** `GET /api/config` (owner, NIP-98). */
export function getConfig(): Promise<ConfigResponse> {
  return request("/api/config", { auth: true });
}

/**
 * `PUT /api/config` (owner, NIP-98) with only the settings that change. The
 * server rejects a bad value or a locked setting with a 400.
 */
export function putConfig(patch: ConfigPatch): Promise<ConfigResponse> {
  return request("/api/config", { method: "PUT", body: patch, auth: true });
}

/** Response of `POST /api/authors/fetch`. */
export interface FetchAuthorResult {
  pubkey: string;
  /** Whether the author was pinned now (false: kept already). */
  pinned: boolean;
  /** `replication.maxAuthors` after the call. */
  maxAuthors: number;
  /** Events the bootstrap relays returned, and how many of them were new. */
  found: number;
  stored: number;
}

/**
 * `POST /api/authors/fetch` (owner, NIP-98): keep `pubkey` from now on (pinned,
 * `maxAuthors` one higher) and fetch their profile and latest posts now.
 */
export function fetchAuthor(pubkey: string): Promise<FetchAuthorResult> {
  return request("/api/authors/fetch", {
    method: "POST",
    body: { pubkey },
    auth: true,
  });
}

/** `POST /api/authors/unpin` (owner, NIP-98): undo a pin. */
export function unpinAuthor(
  pubkey: string,
): Promise<{ pubkey: string; unpinned: boolean; maxAuthors: number }> {
  return request("/api/authors/unpin", {
    method: "POST",
    body: { pubkey },
    auth: true,
  });
}

// --- Discussions and community (docs/SITES.md, 2.15) -------------------------

/** A role on the node, as `GET /api/community/role/<pubkey>` answers it. */
export type CommunityRole =
  | "owner"
  | "moderator"
  | "member"
  | "pending"
  | "visitor";

/** `GET /api/community`; `null` when the node has no community (404). */
export async function getCommunity(
  signal?: AbortSignal,
): Promise<CommunityInfo | null> {
  try {
    return await request<CommunityInfo>("/api/community", { signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** `GET /api/community/role/<pubkey hex>`. */
export async function getCommunityRole(
  pubkey: string,
  signal?: AbortSignal,
): Promise<CommunityRole> {
  const answer = await request<{ role: CommunityRole }>(
    `/api/community/role/${encodeURIComponent(pubkey)}`,
    { signal },
  );
  return answer.role;
}

/**
 * `DELETE /api/discussions/log` (owner, NIP-98): erase the moderation log, or
 * with `before` (unix seconds) only the entries older than that.
 */
export async function eraseDiscussionLog(before?: number): Promise<void> {
  const query = before === undefined ? "" : `?before=${before}`;
  await request<unknown>(`/api/discussions/log${query}`, {
    method: "DELETE",
    auth: true,
  });
}

// --- Private messages (docs/MESSAGES.md) ----------------------------------------

/** `GET /api/messages/mailbox`: the caller's mailbox on the node. */
export interface MailboxInfo {
  /** Whether the node keeps private messages for the caller. */
  mailbox: boolean;
  messages: number;
  bytes: number;
  maxMessages: number;
  maxBytes: number;
}

/** `GET /api/messages/mailbox` (NIP-98, signed by the caller). */
export function getMailbox(): Promise<MailboxInfo> {
  return request<MailboxInfo>("/api/messages/mailbox", { auth: true });
}

/**
 * `POST /api/messages/erase` (NIP-98): erase gift wraps from the caller's
 * mailbox. Resolves to how many were erased.
 */
export async function eraseMessages(ids: readonly string[]): Promise<number> {
  const answer = await request<{ erased: number }>("/api/messages/erase", {
    method: "POST",
    body: { ids },
    auth: true,
  });
  return answer.erased;
}
