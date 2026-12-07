/**
 * The node of an element, and what the library reads from a node's API.
 * Contract: `docs/SITES.md`, 2.4 ("The node of an element"), 2.2 (the status
 * fields) and 2.15 (`GET /api/community`, `GET /api/community/role/<hex>`).
 *
 * On-site the node is the origin the library was loaded from. Off-site it is
 * the element's `node` attribute, else `<meta name="ss-node">`, else there is
 * none. The library never uses its own origin as the node of an off-site page.
 *
 * Answers of the API are cached per node for a minute, so that the elements of
 * one page share one request.
 *
 * @module
 */
import { LIBRARY_ORIGIN, ON_SITE } from "./policy.ts";

/** Where the library runs, for {@link resolveNode}. */
export interface NodeContext {
  onSite: boolean;
  /** Origin the library was loaded from. */
  libraryOrigin: string | null;
  /** The element's `node` attribute. */
  attribute?: string | null;
  /** Content of `<meta name="ss-node">`. */
  meta?: string | null;
}

/** The origin of an `http:` or `https:` URL, or `null`. */
export function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The node by the rule of 2.4, as an origin (`https://host[:port]`), or `null`. */
export function resolveNode(context: NodeContext): string | null {
  if (context.onSite) return context.libraryOrigin;
  return originOf(context.attribute) ?? originOf(context.meta);
}

function metaNode(): string | null {
  return globalThis.document?.querySelector('meta[name="ss-node"]')
    ?.getAttribute("content") ?? null;
}

/** The node of `element` (see the module documentation), or `null`. */
export function nodeOf(element: Element): string | null {
  return resolveNode({
    onSite: ON_SITE,
    libraryOrigin: LIBRARY_ORIGIN,
    attribute: element.getAttribute("node"),
    meta: metaNode(),
  });
}

/** The node of the page as a whole (for the viewer's role), or `null`. */
export function pageNode(): string | null {
  return resolveNode({
    onSite: ON_SITE,
    libraryOrigin: LIBRARY_ORIGIN,
    meta: metaNode(),
  });
}

// --- The node's API ------------------------------------------------------------------

/** What the library uses of `GET /api/status`. */
export interface NodeStatus {
  /** Hex public key of the owner, or `null` before setup. */
  owner: string | null;
  /** The node's relay URL. */
  relayUrl: string;
  publicUrl?: string;
  publicSparql: boolean;
  /** Whether the node serves a site; the web client is then under `/app/`. */
  site?: boolean;
  /** The community address, or `null`. */
  community?: string | null;
  discussions?: { origins: string[]; visitors: "off" | "moderated" };
  /** Private messages (`docs/MESSAGES.md`); absent on older nodes. */
  messages?: { enabled: boolean; powBits: number };
  /** Whether `POST /api/translate` translates (SITES.md 2.15); absent on older nodes. */
  translate?: boolean;
}

/** `GET /api/community` (`docs/SITES.md`, 2.15). */
export interface Community {
  id: string;
  address: string;
  owner: string;
  moderators: string[];
  members: number;
  name: string;
  description?: string;
  image?: string;
  joinRequests: "off" | "moderated";
  visitorPosts: "off" | "moderated";
}

/** The role `GET /api/community/role/<hex>` answers. */
export type ApiRole = "owner" | "moderator" | "member" | "pending" | "visitor";

/** An answer of the node that is not what was asked for. */
export class NodeError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "NodeError";
  }
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<unknown> }>();

/** Forget cached answers of `node` (all of them without a node). */
export function invalidateNode(node?: string): void {
  if (!node) cache.clear();
  else {for (const key of cache.keys()) {
      if (key.startsWith(node + "/")) cache.delete(key);
    }}
}

/** How long {@link getJson} waits for the node by default. */
export const NODE_TIMEOUT_MS = 10_000;

/**
 * GET a JSON document of the node, cached for a minute. `null` on 404. A node
 * that does not answer within `timeoutMs` (headers and body) is a
 * {@link NodeError}: no caller waits on a hanging node forever.
 */
export function getJson<T>(
  node: string,
  path: string,
  timeoutMs = NODE_TIMEOUT_MS,
): Promise<T | null> {
  const url = node + path;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Promise<T>;
  const abort = new AbortController();
  const fetched = (async () => {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { accept: "application/json" },
        signal: abort.signal,
      });
    } catch (error) {
      throw new NodeError(`Node unreachable: ${(error as Error).message}`);
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new NodeError(`${path}: HTTP ${response.status}`, response.status);
    }
    return await response.json() as T;
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new NodeError(`${path}: no answer within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  // A fetch that ignores the signal still cannot hold the caller.
  fetched.catch(() => {});
  const value = Promise.race([fetched, timedOut]).finally(() =>
    clearTimeout(timer)
  );
  cache.set(url, { at: Date.now(), value });
  value.catch(() => cache.delete(url));
  return value;
}

/** `GET /api/status` of the node. */
export async function nodeStatus(node: string): Promise<NodeStatus> {
  const status = await getJson<NodeStatus>(node, "/api/status");
  if (!status) throw new NodeError("This is not a Scuttlesaurus node", 404);
  return status;
}

/** Hex pubkeys of every graph author (`GET /api/graph`). */
export async function graphAuthors(node: string): Promise<string[]> {
  const graph = await getJson<{ distances?: Record<string, number> }>(
    node,
    "/api/graph",
  );
  return Object.keys(graph?.distances ?? {});
}

/** The node's community, or `null` without one. */
export function nodeCommunity(node: string): Promise<Community | null> {
  return getJson<Community>(node, "/api/community");
}

/**
 * The role of `pubkey` on the node. A node that does not answer the role
 * endpoint is asked for its owner instead.
 */
export async function nodeRole(node: string, pubkey: string): Promise<ApiRole> {
  try {
    const answer = await getJson<{ role?: ApiRole }>(
      node,
      `/api/community/role/${pubkey}`,
    );
    if (answer?.role) return answer.role;
  } catch {
    // fall back to the owner below
  }
  const status = await nodeStatus(node);
  return status.owner === pubkey ? "owner" : "visitor";
}

/**
 * Base URL of the web client of the node, with a trailing slash: `/app/` on a
 * node that serves a site, else `/` (`docs/SITES.md`, 2.3).
 */
export function appBase(node: string, status: NodeStatus): string {
  return `${node}${status.site ? "/app/" : "/"}`;
}

/** The node's relay URL as a `ws:` or `wss:` URL. */
export function relayOf(node: string, status?: NodeStatus): string {
  if (status?.relayUrl && /^wss?:\/\//.test(status.relayUrl)) {
    return status.relayUrl;
  }
  return node.replace(/^http/, "ws") + "/";
}
