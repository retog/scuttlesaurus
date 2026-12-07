/**
 * The API of hosted discussions and the community: held comments, the acts
 * of moderators, the moderation log, the status of a comment, the community,
 * roles and join requests. Contract: `docs/SITES.md`, 2.15.
 *
 * "Moderator" endpoints need NIP-98 signed by a current moderator, "caller"
 * endpoints NIP-98 signed by anybody. Requests with a body must carry a
 * `payload` tag that matches it.
 * @module
 */
import { validateEvent, verifyEvent } from "@nostr/tools/pure";
import type { ModeratorCall, Node, NostrEvent } from "../types.ts";
import { externalBase } from "../base_url.ts";
import { clientAddress, noteLimitReached } from "../client_address.ts";
import {
  MAX_REQUEST_MESSAGE,
  MAX_REQUEST_PROFILE_BYTES,
} from "../discussions/mod.ts";
import {
  type Authorization,
  authorizeOwner,
  authorizeSigner,
} from "./nip98.ts";
import {
  decodeUtf8Exact,
  MAX_JSON_BODY,
  NO_BODY,
  parseJsonObject,
  readBody,
} from "./body.ts";
import { MAX_FUTURE_SECONDS } from "../store/event_store.ts";
import {
  errorResponse,
  HttpError,
  jsonResponse,
  methodNotAllowed,
} from "./respond.ts";

/** An endpoint; `match` holds the path parameter, if the path has one. */
type Endpoint = (
  node: Node,
  request: Request,
  match: string,
) => Promise<Response>;

/** A path pattern and the endpoint for each method. */
interface Route {
  pattern: RegExp;
  methods: Partial<Record<string, Endpoint>>;
}

const ROUTES: Route[] = [
  { pattern: /^\/api\/discussions\/pending$/, methods: { GET: getPending } },
  {
    pattern: /^\/api\/discussions\/status\/([^/]+)$/,
    methods: { GET: getStatus },
  },
  { pattern: /^\/api\/discussions\/admit$/, methods: { POST: postAdmit } },
  { pattern: /^\/api\/discussions\/reject$/, methods: { POST: postReject } },
  { pattern: /^\/api\/discussions\/remove$/, methods: { POST: postRemove } },
  { pattern: /^\/api\/discussions\/restore$/, methods: { POST: postRestore } },
  {
    pattern: /^\/api\/discussions\/log$/,
    methods: { GET: getLog, DELETE: deleteLog },
  },
  { pattern: /^\/api\/community$/, methods: { GET: getCommunity } },
  { pattern: /^\/api\/community\/role\/([^/]+)$/, methods: { GET: getRole } },
  {
    pattern: /^\/api\/community\/requests$/,
    methods: { GET: getRequests, POST: postRequest },
  },
  {
    pattern: /^\/api\/community\/requests\/([^/]+)$/,
    methods: { DELETE: deleteRequest },
  },
];

const HEX64 = /^[0-9a-f]{64}$/;
/** Default and largest page of `GET /api/discussions/log`. */
const LOG_PAGE = 50;
const MAX_LOG_PAGE = 200;

/**
 * Answer a request for one of the endpoints of this module, or return
 * undefined when the path is not one of them. A known path with another
 * method is a 405.
 */
export function handleDiscussionsApi(
  node: Node,
  request: Request,
  path: string,
): Promise<Response> | undefined {
  for (const route of ROUTES) {
    const match = route.pattern.exec(path);
    if (match === null) continue;
    const endpoint = route.methods[request.method];
    if (endpoint === undefined) {
      return Promise.resolve(methodNotAllowed(Object.keys(route.methods)));
    }
    let parameter: string;
    try {
      parameter = decodeURIComponent(match[1] ?? "");
    } catch {
      return Promise.resolve(errorResponse(400, "malformed path"));
    }
    return endpoint(node, request, parameter);
  }
  return undefined;
}

// --- authorization ---------------------------------------------------------------

/** NIP-98 signed by a current moderator. */
function authorizeModerator(
  node: Node,
  request: Request,
  body: Uint8Array,
  requirePayload: boolean,
): Promise<Authorization | Response> {
  return authorizeSigner(request, node.configManager.config, body, {
    requirePayload,
    allowed: (pubkey) => node.community.isModerator(pubkey),
    refusal: "only a moderator of this node may do that",
  });
}

/**
 * The call as the moderation log records it.
 *
 * @param body The request body decoded by {@link decodeUtf8Exact}, so that
 *   it is the body verbatim (`docs/SITES.md`, 2.11), or null without one.
 */
function callOf(
  node: Node,
  request: Request,
  authorization: Authorization,
  body: string | null,
): ModeratorCall {
  return {
    moderator: authorization.pubkey,
    authorization: authorization.event,
    body,
    origin: new URL(externalBase(request, node.configManager.config)).origin,
  };
}

/**
 * Read the body of a moderator's request, check that it is UTF-8 that
 * decodes without loss, authorize it with a required `payload` tag, and
 * parse it as a JSON object.
 */
async function moderatorBody(
  node: Node,
  request: Request,
): Promise<
  | { call: ModeratorCall; json: Record<string, unknown> }
  | Response
> {
  const body = await readBody(request, MAX_JSON_BODY);
  const text = decodeUtf8Exact(body);
  const authorized = await authorizeModerator(node, request, body, true);
  if (authorized instanceof Response) return authorized;
  return {
    call: callOf(node, request, authorized, text),
    json: parseJsonObject(text),
  };
}

/** The hex `id` of a body. @throws {HttpError} 400 when it has none. */
function idOf(json: Record<string, unknown>): string {
  const id = json.id;
  if (typeof id !== "string" || !HEX64.test(id)) {
    throw new HttpError(400, "id must be a hex event id");
  }
  return id;
}

const noContent = () => new Response(null, { status: 204 });

// --- discussions -------------------------------------------------------------

/** `GET /api/discussions/pending` (moderator): the held comments. */
async function getPending(node: Node, request: Request): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  const held = await node.discussions.held();
  return jsonResponse({
    comments: held.map(({ event, receivedAt }) => ({ event, receivedAt })),
  });
}

/** `GET /api/discussions/status/<id>`: published, pending, removed or unknown. */
async function getStatus(
  node: Node,
  _request: Request,
  id: string,
): Promise<Response> {
  if (!HEX64.test(id)) throw new HttpError(400, "not a hex event id");
  return jsonResponse({ status: await node.discussions.status(id) });
}

/** `POST /api/discussions/admit` (moderator) with `{ "event": NostrEvent }`. */
async function postAdmit(node: Node, request: Request): Promise<Response> {
  const parsed = await moderatorBody(node, request);
  if (parsed instanceof Response) return parsed;
  const result = await node.discussions.admit(parsed.json.event, parsed.call);
  return result.ok ? noContent() : errorResponse(422, result.reason);
}

/** `POST /api/discussions/reject` (moderator) with `{ "id": hex }`. */
async function postReject(node: Node, request: Request): Promise<Response> {
  const parsed = await moderatorBody(node, request);
  if (parsed instanceof Response) return parsed;
  return await node.discussions.reject(idOf(parsed.json), parsed.call)
    ? noContent()
    : errorResponse(404, "no such comment is held");
}

/** `POST /api/discussions/remove` (moderator) with `{ "id": hex }`. */
async function postRemove(node: Node, request: Request): Promise<Response> {
  const parsed = await moderatorBody(node, request);
  if (parsed instanceof Response) return parsed;
  return await node.discussions.remove(idOf(parsed.json), parsed.call)
    ? noContent()
    : errorResponse(404, "not a shown comment of a hosted discussion");
}

/** `POST /api/discussions/restore` (moderator) with `{ "id": hex }`. */
async function postRestore(node: Node, request: Request): Promise<Response> {
  const parsed = await moderatorBody(node, request);
  if (parsed instanceof Response) return parsed;
  return await node.discussions.restore(idOf(parsed.json), parsed.call)
    ? noContent()
    : errorResponse(404, "not a removed comment");
}

/**
 * `GET /api/discussions/log` (moderator): entries newest first, with
 * `?before=<unix>` and `?limit=<n>` (default 50, at most 200).
 */
async function getLog(node: Node, request: Request): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  const query = new URL(request.url).searchParams;
  const before = integerParameter(query, "before");
  const limit = Math.min(
    integerParameter(query, "limit") ?? LOG_PAGE,
    MAX_LOG_PAGE,
  );
  if (limit < 1) throw new HttpError(400, "limit must be at least 1");
  return jsonResponse({
    entries: await node.discussions.log({ before, limit }),
  });
}

/** `DELETE /api/discussions/log` (owner): all entries, or those before `before`. */
async function deleteLog(node: Node, request: Request): Promise<Response> {
  const owner = await authorizeOwner(
    request,
    node.configManager.config,
    NO_BODY,
  );
  if (typeof owner !== "string") return owner;
  const before = integerParameter(new URL(request.url).searchParams, "before");
  await node.discussions.eraseLog(before);
  return noContent();
}

/** A non-negative integer query parameter, if present. @throws 400 otherwise. */
function integerParameter(
  query: URLSearchParams,
  name: string,
): number | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  if (!/^\d{1,15}$/.test(value)) {
    throw new HttpError(400, `${name} must be a non-negative integer`);
  }
  return Number(value);
}

// --- community -----------------------------------------------------------------

/** `GET /api/community`: the community, or 404 without one. */
function getCommunity(node: Node): Promise<Response> {
  const info = node.community.info();
  return Promise.resolve(
    info === undefined
      ? errorResponse(404, "this node has no community")
      : jsonResponse(info),
  );
}

/** `GET /api/community/role/<pubkey hex>`; `pending` for a visitor who asked to join. */
function getRole(
  node: Node,
  _request: Request,
  pubkey: string,
): Promise<Response> {
  if (!HEX64.test(pubkey)) throw new HttpError(400, "not a hex public key");
  const role = node.community.role(pubkey);
  return Promise.resolve(jsonResponse({
    role: role === "visitor" && node.discussions.hasRequest(pubkey)
      ? "pending"
      : role,
  }));
}

/**
 * The `profile` of a join request: absent, or the caller's own kind 0, signed
 * and not too large. @throws {HttpError} 400 otherwise.
 */
function requestProfile(
  value: unknown,
  caller: string,
): NostrEvent | undefined {
  // Absent means no profile; `null` is not a profile and is refused.
  if (value === undefined) return undefined;
  const fail = (why: string) => {
    throw new HttpError(400, `profile ${why}`);
  };
  if (
    new TextEncoder().encode(JSON.stringify(value)).length >
      MAX_REQUEST_PROFILE_BYTES
  ) {
    fail(`may be ${MAX_REQUEST_PROFILE_BYTES} bytes at most`);
  }
  const event = value as NostrEvent;
  let valid = false;
  try {
    valid = typeof value === "object" && validateEvent(value) &&
      verifyEvent(event);
  } catch {
    valid = false;
  }
  if (!valid) fail("must be a signed Nostr event");
  if (event.kind !== 0) fail("must be of kind 0");
  if (event.pubkey !== caller) fail("must be signed by the caller");
  if (event.created_at > Math.floor(Date.now() / 1000) + MAX_FUTURE_SECONDS) {
    fail("lies in the future");
  }
  try {
    const content = JSON.parse(event.content);
    if (
      typeof content !== "object" || content === null || Array.isArray(content)
    ) {
      fail("content must be a JSON object");
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    fail("content must be a JSON object");
  }
  return event;
}

/**
 * `POST /api/community/requests` (caller) with `{ "message": string }` and
 * optionally `"profile"`: the caller's signed kind 0.
 */
async function postRequest(node: Node, request: Request): Promise<Response> {
  const body = await readBody(request, MAX_JSON_BODY);
  const authorized = await authorizeSigner(
    request,
    node.configManager.config,
    body,
    { requirePayload: true },
  );
  if (authorized instanceof Response) return authorized;
  if (node.community.address() === undefined) {
    return errorResponse(404, "this node has no community");
  }
  const json = parseJsonObject(body);
  const message = json.message;
  const profile = requestProfile(json.profile, authorized.pubkey);
  if (typeof message !== "string") {
    throw new HttpError(400, "message must be a string");
  }
  if ([...message].length > MAX_REQUEST_MESSAGE) {
    throw new HttpError(
      400,
      `message may be ${MAX_REQUEST_MESSAGE} characters at most`,
    );
  }
  const outcome = await node.discussions.requestToJoin(
    authorized.pubkey,
    message,
    clientAddress(request),
    profile,
  );
  switch (outcome.status) {
    case "member":
      return jsonResponse({ status: "member" }, 200);
    case "pending":
      return jsonResponse({ status: "pending" }, 202);
    case "closed":
      return errorResponse(403, "this community takes no join requests");
    case "muted":
      return errorResponse(403, "you are muted on this node");
    case "rate-limited":
      noteLimitReached(request);
      return errorResponse(429, "too many join requests, try again later", {
        "Retry-After": String(Math.max(1, Math.ceil(outcome.retryAfter))),
      });
  }
}

/** `GET /api/community/requests` (moderator): the pending join requests. */
async function getRequests(node: Node, request: Request): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  const requests = await node.discussions.requests();
  return jsonResponse({
    requests: requests.map(({ pubkey, message, receivedAt, profile }) => ({
      pubkey,
      message,
      receivedAt,
      ...(profile ? { profile } : {}),
    })),
  });
}

/** `DELETE /api/community/requests/<pubkey>` (moderator): reject a request. */
async function deleteRequest(
  node: Node,
  request: Request,
  pubkey: string,
): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  if (!HEX64.test(pubkey)) throw new HttpError(400, "not a hex public key");
  const call = callOf(node, request, authorized, null);
  return await node.discussions.rejectRequest(pubkey, call)
    ? noContent()
    : errorResponse(404, "no such join request");
}
