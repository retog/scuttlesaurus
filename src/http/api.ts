/**
 * The node API under `/api/`: status, social graph, first-run setup and the
 * owner's settings. Contract: `docs/ARCHITECTURE.md`, "Node API"; the
 * `discussions` and `community` settings: `docs/SITES.md`, 2.2. The
 * endpoints of discussions and the community are in `discussions_api.ts`
 * (contract: `docs/SITES.md`, 2.15).
 * @module
 */
import type {
  CommunityConfig,
  ConfigPatch,
  DiscussionsConfig,
  Filter,
  MessagesConfig,
  Node,
  ReplicationConfig,
  StoreStats,
} from "../types.ts";
import * as nip19 from "@nostr/tools/nip19";
import { authorizeOwner } from "./nip98.ts";
import { handleDiscussionsApi } from "./discussions_api.ts";
import { handleMessagesApi } from "./messages_api.ts";
import {
  isRecord,
  MAX_JSON_BODY,
  NO_BODY,
  parseJsonObject,
  readBody,
} from "./body.ts";
import { cachedStats, graphDocument, statusDocument } from "./status.ts";
import { TranslateProxy } from "./translate.ts";
import {
  errorResponse,
  HttpError,
  jsonResponse,
  messageOf,
  methodNotAllowed,
} from "./respond.ts";

/** What the API handlers share: the node and the caches and locks they use. */
export interface ApiContext {
  node: Node;
  /** Store statistics, cached for a few seconds. */
  stats: () => Promise<StoreStats>;
  /** Runs tasks one after another; used so that setup happens once. */
  serialize: <T>(task: () => Promise<T>) => Promise<T>;
  /** The translation proxy and its limits (`docs/SITES.md`, 2.15). */
  translate: TranslateProxy;
}

/** An endpoint: the handler for one path and method. */
type Endpoint = (context: ApiContext, request: Request) => Promise<Response>;

/** The API's paths, and the endpoint for each method. */
const ENDPOINTS = new Map<string, Partial<Record<string, Endpoint>>>([
  ["/api/status", { GET: getStatus }],
  ["/api/graph", { GET: getGraph }],
  ["/api/replication/plan", { GET: getReplicationPlan }],
  ["/api/setup", { POST: postSetup }],
  ["/api/config", { GET: getConfig, PUT: putConfig }],
  ["/api/translate", { POST: postTranslate }],
  ["/api/authors/fetch", { POST: postFetchAuthor }],
  ["/api/authors/unpin", { POST: postUnpinAuthor }],
]);

/** Create the shared state of the API for a node. */
export function createApiContext(
  node: Node,
  translate: TranslateProxy = new TranslateProxy(),
): ApiContext {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    node,
    translate,
    stats: cachedStats(node.events),
    serialize<T>(task: () => Promise<T>): Promise<T> {
      const run = queue.then(task);
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

/**
 * Answer a request whose path is under `/api/`. Unknown paths are 404 and
 * known paths with another method are 405.
 */
export function handleApi(
  context: ApiContext,
  request: Request,
  path: string,
): Promise<Response> {
  const methods = ENDPOINTS.get(path);
  if (methods === undefined) {
    // Discussions and the community (docs/SITES.md, 2.15).
    return handleDiscussionsApi(context.node, request, path) ??
      handleMessagesApi(context.node, request, path) ??
      Promise.resolve(errorResponse(404, "no such API endpoint"));
  }
  const endpoint = methods[request.method];
  if (endpoint === undefined) {
    return Promise.resolve(methodNotAllowed(Object.keys(methods)));
  }
  return endpoint(context, request).catch((error) => {
    if (error instanceof ResponseError) return error.response;
    throw error;
  });
}

/** `GET /api/status`: the public status of the node. */
async function getStatus(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  return jsonResponse(
    await statusDocument(context.node, request, context.stats),
  );
}

/**
 * `POST /api/translate`: forwarded to `TRANSLATE_URL`; 404 without it
 * (`docs/SITES.md`, 2.15).
 */
function postTranslate(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  return context.translate.handle(
    context.node.configManager.config.translate,
    request,
  );
}

/**
 * `GET /api/replication/plan`: how the relay plan came about (the `plan` of
 * the status); with `?author=<npub or hex>`, why that author is asked from
 * the relays they are asked from (`docs/ARCHITECTURE.md`, "Planning").
 */
function getReplicationPlan(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  const replicator = context.node.replicator;
  const param = new URL(request.url).searchParams.get("author");
  if (param === null) {
    const plan = replicator.status().plan;
    if (!plan) throw new HttpError(404, "no plan yet");
    return Promise.resolve(jsonResponse(plan));
  }
  let pubkey: string;
  try {
    pubkey = toPubkey(param);
  } catch {
    throw new HttpError(400, "author must be an npub or a hex public key");
  }
  const explained = replicator.explainAuthor(pubkey);
  if (!explained) {
    throw new HttpError(404, "no plan yet, or the author is not replicated");
  }
  return Promise.resolve(jsonResponse(explained));
}

/** `GET /api/graph`: the owner's social graph with each author's distance. */
function getGraph(context: ApiContext): Promise<Response> {
  const config = context.node.configManager.config;
  return Promise.resolve(jsonResponse(graphDocument(config, context.node)));
}

/**
 * `POST /api/setup` with `{ "owner": "<npub or hex>" }`. Works once: the owner
 * is set only while the node has none.
 */
async function postSetup(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  const { node } = context;
  if (node.configManager.config.owner !== undefined) {
    throw new HttpError(409, "the node already has an owner");
  }
  const body = parseJsonObject(await readBody(request, MAX_JSON_BODY));
  const owner = body.owner;
  if (typeof owner !== "string") {
    throw new HttpError(400, "owner must be an npub or a hex public key");
  }

  return await context.serialize(async () => {
    if (node.configManager.config.owner !== undefined) {
      throw new HttpError(409, "the node already has an owner");
    }
    try {
      await node.configManager.update({ owner });
    } catch (error) {
      throw new HttpError(400, messageOf(error));
    }
    return jsonResponse(await statusDocument(node, request, context.stats));
  });
}

/** `GET /api/config` (owner): the changeable settings and the locked ones. */
async function getConfig(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  const { configManager } = context.node;
  const owner = await authorizeOwner(request, configManager.config, NO_BODY);
  if (typeof owner !== "string") return owner;
  return jsonResponse(configDocument(context));
}

/**
 * `PUT /api/config` (owner) with a `ConfigPatch`. The values are checked by the
 * configuration; a rejected value or a locked setting is a 400.
 */
async function putConfig(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  const { configManager } = context.node;
  const body = await readBody(request, MAX_JSON_BODY);
  const owner = await authorizeOwner(request, configManager.config, body);
  if (typeof owner !== "string") return owner;

  const patch = toPatch(parseJsonObject(body));
  // One after another with pins and unpins, which read and raise maxAuthors.
  await context.serialize(() => updateConfig(context, patch));
  return jsonResponse(configDocument(context));
}

/** What is fetched of an author at once: profile, lists, recent posts. */
const AUTHOR_LISTS = [0, 3, 10002];
const AUTHOR_POSTS = [1, 6, 30023];
const AUTHOR_POSTS_LIMIT = 50;
/** The largest `replication.maxAuthors` the configuration accepts. */
const MAX_AUTHORS_LIMIT = 100_000;

/** Carries a ready response (such as a failed authorization) as an error. */
class ResponseError extends Error {
  constructor(readonly response: Response) {
    super("response");
  }
}

/**
 * `POST /api/authors/fetch` (owner) with `{ "pubkey": "<npub or hex>" }`: keep
 * an author the social graph does not (`docs/ARCHITECTURE.md`, "Node API").
 * Their profile, follow and relay lists and latest posts are fetched from the
 * bootstrap relays and stored first, while replication runs undisturbed.
 * Then, unless the graph keeps them already, they are added to
 * `replication.pinned` and `replication.maxAuthors` is raised by one (unless
 * locked or at its maximum), so that nobody else is displaced. Muted authors
 * are refused with 409.
 */
async function postFetchAuthor(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  const { node } = context;
  const { configManager } = node;
  const pubkey = await authorizedPubkey(context, request);
  const owner = configManager.config.owner!;
  if (pubkey === owner) throw new HttpError(400, "that is the owner");
  if ((await node.events.mutes(owner)).includes(pubkey)) {
    throw new HttpError(409, "the owner has muted this author");
  }

  const filters: Filter[] = [
    { authors: [pubkey], kinds: AUTHOR_LISTS },
    { authors: [pubkey], kinds: AUTHOR_POSTS, limit: AUTHOR_POSTS_LIMIT },
  ];
  const found = (await node.replicator.lookup(filters)).filter((event) =>
    event.pubkey === pubkey
  );
  let stored = 0;
  for (const event of found) {
    if (node.blobFilter.refuses(event)) continue;
    try {
      const result = await node.events.add(event, {
        verified: true,
        priority: true,
      });
      if (result.status === "stored") stored++;
    } catch (error) {
      console.error("fetching an author: an event was not stored:", error);
    }
  }

  const pinned = await context.serialize(async () => {
    const { replication } = configManager.config;
    if (
      node.graph.distance(pubkey) !== undefined ||
      replication.pinned.includes(pubkey)
    ) return false;
    const patch: Partial<ReplicationConfig> = {
      pinned: [...replication.pinned, pubkey],
    };
    if (
      !configManager.locked.has("replication.maxAuthors") &&
      replication.maxAuthors < MAX_AUTHORS_LIMIT
    ) {
      patch.maxAuthors = replication.maxAuthors + 1;
    }
    await updateConfig(context, { replication: patch });
    return true;
  });
  return jsonResponse({
    pubkey,
    pinned,
    maxAuthors: configManager.config.replication.maxAuthors,
    found: found.length,
    stored,
  });
}

/**
 * `POST /api/authors/unpin` (owner) with `{ "pubkey": "<npub or hex>" }`: the
 * reverse of a pin. Removes the author from `replication.pinned` and lowers
 * `replication.maxAuthors` by one (unless locked). Answers `{ pubkey, unpinned,
 * maxAuthors }`; `unpinned` is false when they were not pinned.
 */
async function postUnpinAuthor(
  context: ApiContext,
  request: Request,
): Promise<Response> {
  const { configManager } = context.node;
  const pubkey = await authorizedPubkey(context, request);
  const unpinned = await context.serialize(async () => {
    const { replication } = configManager.config;
    if (!replication.pinned.includes(pubkey)) return false;
    const patch: Partial<ReplicationConfig> = {
      pinned: replication.pinned.filter((p) => p !== pubkey),
    };
    if (
      !configManager.locked.has("replication.maxAuthors") &&
      replication.maxAuthors > 1
    ) {
      patch.maxAuthors = replication.maxAuthors - 1;
    }
    await updateConfig(context, { replication: patch });
    return true;
  });
  return jsonResponse({
    pubkey,
    unpinned,
    maxAuthors: configManager.config.replication.maxAuthors,
  });
}

/** The `pubkey` of an owner-signed JSON body; HTTP errors otherwise. */
async function authorizedPubkey(
  context: ApiContext,
  request: Request,
): Promise<string> {
  const { configManager } = context.node;
  const body = await readBody(request, MAX_JSON_BODY);
  const owner = await authorizeOwner(request, configManager.config, body);
  if (typeof owner !== "string") throw new ResponseError(owner);
  try {
    return toPubkey(parseJsonObject(body).pubkey);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "pubkey must be an npub or a hex public key");
  }
}

/** Apply a patch; a rejected value is a 400. */
async function updateConfig(
  context: ApiContext,
  patch: ConfigPatch,
): Promise<void> {
  try {
    await context.node.configManager.update(patch);
  } catch (error) {
    throw new HttpError(400, messageOf(error));
  }
}

/** A hex public key from an npub or hex string. */
function toPubkey(value: unknown): string {
  if (typeof value === "string") {
    const text = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase();
    const decoded = nip19.decode(text);
    if (decoded.type === "npub") return decoded.data;
  }
  throw new Error("not a public key");
}

/** The settings document of `GET` and `PUT /api/config`. */
function configDocument(context: ApiContext): unknown {
  const { configManager } = context.node;
  const config = configManager.config;
  return {
    settings: {
      owner: config.owner ?? null,
      name: config.name,
      description: config.description,
      publicUrl: config.publicUrl ?? null,
      replication: config.replication,
      discussions: config.discussions,
      community: {
        id: config.community.id ?? null,
        joinRequests: config.community.joinRequests,
        visitorPosts: config.community.visitorPosts,
      },
      messages: config.messages,
    },
    locked: [...configManager.locked].sort(),
  };
}

/**
 * Narrow a JSON object to a `ConfigPatch`. Only the known keys are taken, and
 * their JSON types are checked here. The configuration checks the values.
 *
 * @throws {HttpError} 400 when a key has the wrong JSON type.
 */
function toPatch(source: Record<string, unknown>): ConfigPatch {
  const patch: ConfigPatch = {};
  for (const key of ["owner", "name", "description", "publicUrl"] as const) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new HttpError(400, `${key} must be a string`);
    }
    patch[key] = value;
  }
  const replication = source.replication;
  if (replication !== undefined) {
    if (!isRecord(replication)) {
      throw new HttpError(400, "replication must be an object");
    }
    // Each field is checked by the configuration when the patch is applied.
    patch.replication = replication as Partial<ReplicationConfig>;
  }
  const discussions = source.discussions;
  if (discussions !== undefined) {
    if (!isRecord(discussions)) {
      throw new HttpError(400, "discussions must be an object");
    }
    patch.discussions = discussions as Partial<DiscussionsConfig>;
  }
  const community = source.community;
  if (community !== undefined) {
    if (!isRecord(community)) {
      throw new HttpError(400, "community must be an object");
    }
    const { id, ...rest } = community;
    if (id !== undefined && id !== null && typeof id !== "string") {
      throw new HttpError(400, "community.id must be a string or null");
    }
    patch.community = rest as Partial<CommunityConfig>;
    // null and "" both remove the community.
    if (id !== undefined) patch.community.id = id ?? "";
  }
  const messages = source.messages;
  if (messages !== undefined) {
    if (!isRecord(messages)) {
      throw new HttpError(400, "messages must be an object");
    }
    patch.messages = messages as Partial<MessagesConfig>;
  }
  return patch;
}
