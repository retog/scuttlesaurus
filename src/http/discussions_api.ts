/**
 * The API of hosted discussions and the community: held comments, the acts
 * of moderators, the moderation log, the status of a comment, the community,
 * roles, join requests and requests for configured roles. Contract:
 * `docs/SITES.md`, 2.15.
 *
 * "Moderator" endpoints need NIP-98 signed by a current moderator, "caller"
 * endpoints NIP-98 signed by anybody. Requests with a body must carry a
 * `payload` tag that matches it.
 * @module
 */
import type { ModeratorCall, Node, RoleRequestOutcome } from "../types.ts";
import { externalBase } from "../base_url.ts";
import { clientAddress, noteLimitReached } from "../client_address.ts";
import { MAX_REQUEST_MESSAGE } from "../discussions/mod.ts";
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
import {
  errorResponse,
  HttpError,
  jsonResponse,
  methodNotAllowed,
} from "./respond.ts";

/** An endpoint; `match` and `more` hold the path parameters, if any. */
type Endpoint = (
  node: Node,
  request: Request,
  match: string,
  ...more: string[]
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
  {
    pattern: /^\/api\/community\/roles\/([^/]+)\/holders$/,
    methods: { GET: getHolders, POST: postHolder },
  },
  {
    pattern: /^\/api\/community\/roles\/([^/]+)\/holders\/([^/]+)$/,
    methods: { DELETE: deleteHolder },
  },
];

const HEX64 = /^[0-9a-f]{64}$/;
/** The id of the built-in role in `roles` (`docs/SITES.md`, 2.10). */
const MODERATOR_ROLE = "moderator";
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
    let parameters: string[];
    try {
      parameters = match.length > 1
        ? match.slice(1).map((part) => decodeURIComponent(part ?? ""))
        : [""];
    } catch {
      return Promise.resolve(errorResponse(400, "malformed path"));
    }
    const [first, ...more] = parameters;
    return endpoint(node, request, first, ...more);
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

/**
 * `GET /api/community/role/<pubkey hex>`: the role (`pending` for a visitor
 * who asked to join), the configured roles held and those asked for. Private
 * roles (2.10) are left out unless the request is NIP-98 signed by that
 * pubkey or by a moderator; a signature that does not verify is a 401.
 */
async function getRole(
  node: Node,
  request: Request,
  pubkey: string,
): Promise<Response> {
  if (!HEX64.test(pubkey)) throw new HttpError(400, "not a hex public key");
  let insider = false;
  if (request.headers.has("authorization")) {
    const authorized = await authorizeSigner(
      request,
      node.configManager.config,
      NO_BODY,
      {
        allowed: (signer) =>
          signer === pubkey || node.community.isModerator(signer),
        refusal: "only this person and moderators see their private roles",
      },
    );
    if (authorized instanceof Response) return authorized;
    insider = true;
  }
  const shown = (id: string) =>
    insider ||
    node.configManager.config.community.roles.some((role) =>
      role.id === id && role.visibility === "public"
    );
  const role = node.community.role(pubkey);
  return jsonResponse({
    role: role === "visitor" && node.discussions.hasRequest(pubkey)
      ? "pending"
      : role,
    // `moderator` is the built-in role (2.10), carried by the owner too.
    roles: [
      ...(node.community.isModerator(pubkey) ? [MODERATOR_ROLE] : []),
      ...node.community.rolesOf(pubkey).filter(shown),
    ],
    pendingRoles: node.discussions.pendingRoles(pubkey).filter(shown),
  });
}

/** The `role` of a request body or query: absent, or a role id. */
function roleOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new HttpError(400, "role must be the id of a role");
  }
  return value;
}

/**
 * `POST /api/community/requests` (caller) with `{ "message": string }`, and
 * optionally `"role": <id>` to ask for a configured role.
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
  const role = roleOf(json.role);
  if (typeof message !== "string") {
    throw new HttpError(400, "message must be a string");
  }
  if ([...message].length > MAX_REQUEST_MESSAGE) {
    throw new HttpError(
      400,
      `message may be ${MAX_REQUEST_MESSAGE} characters at most`,
    );
  }
  if (role !== undefined) {
    return roleRequestResponse(
      request,
      await node.discussions.requestRole(
        authorized.pubkey,
        role,
        message,
        clientAddress(request),
      ),
    );
  }
  const outcome = await node.discussions.requestToJoin(
    authorized.pubkey,
    message,
    clientAddress(request),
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

/** The answer to a request for a configured role. */
function roleRequestResponse(
  request: Request,
  outcome: RoleRequestOutcome,
): Response {
  switch (outcome.status) {
    case "holder":
      return jsonResponse({ status: "holder" }, 200);
    case "pending":
      return jsonResponse({ status: "pending" }, 202);
    case "unknown":
      return errorResponse(404, "this community has no such role");
    case "closed":
      return errorResponse(403, "this role takes no requests");
    case "muted":
      return errorResponse(403, "you are muted on this node");
    case "not-member":
      return errorResponse(
        403,
        "only members of the community may ask for a role; join the community first",
      );
    case "rate-limited":
      noteLimitReached(request);
      return errorResponse(429, "too many requests, try again later", {
        "Retry-After": String(Math.max(1, Math.ceil(outcome.retryAfter))),
      });
  }
}

/**
 * `GET /api/community/requests` (moderator): the pending join and role
 * requests; a role request has `role`.
 */
async function getRequests(node: Node, request: Request): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  const requests = await node.discussions.requests();
  return jsonResponse({
    requests: requests.map(({ pubkey, role, message, receivedAt }) => ({
      pubkey,
      ...(role !== undefined ? { role } : {}),
      message,
      receivedAt,
    })),
  });
}

/**
 * `DELETE /api/community/requests/<pubkey>` (moderator): reject the join
 * request, or with `?role=<id>` the request for that role.
 */
async function deleteRequest(
  node: Node,
  request: Request,
  pubkey: string,
): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  if (!HEX64.test(pubkey)) throw new HttpError(400, "not a hex public key");
  const role = roleOf(
    new URL(request.url).searchParams.get("role") ?? undefined,
  );
  const call = callOf(node, request, authorized, null);
  return await node.discussions.rejectRequest(pubkey, call, role)
    ? noContent()
    : errorResponse(
      404,
      role === undefined ? "no such join request" : "no such role request",
    );
}

// --- holders of configured roles ---------------------------------------------------

/** The configured role `id`. @throws {HttpError} 404 when there is none. */
function configuredRole(node: Node, id: string) {
  const role = node.community.address() === undefined
    ? undefined
    : node.configManager.config.community.roles.find((r) => r.id === id);
  if (!role) throw new HttpError(404, "this community has no such role");
  return role;
}

/**
 * `GET /api/community/roles/<id>/holders` (moderator): for a private role
 * every grant, with whether it counts now; for a public role the holders.
 */
async function getHolders(
  node: Node,
  request: Request,
  id: string,
): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  const role = configuredRole(node, id);
  return jsonResponse({
    holders: role.visibility === "private"
      ? node.community.grants(id)
      : [...node.community.holders(id)].map((pubkey) => ({
        pubkey,
        active: true,
      })),
  });
}

/**
 * `POST /api/community/roles/<id>/holders` (moderator) with
 * `{ "pubkey": hex }`: grant a private role to a member.
 */
async function postHolder(
  node: Node,
  request: Request,
  id: string,
): Promise<Response> {
  const parsed = await moderatorBody(node, request);
  if (parsed instanceof Response) return parsed;
  const pubkey = parsed.json.pubkey;
  if (typeof pubkey !== "string" || !HEX64.test(pubkey)) {
    throw new HttpError(400, "pubkey must be a hex public key");
  }
  const outcome = await node.discussions.grantRole(id, pubkey, parsed.call);
  switch (outcome.status) {
    case "granted":
      return noContent();
    case "holder":
      return jsonResponse({ status: "holder" }, 200);
    case "unknown":
      return errorResponse(404, "this community has no such role");
    case "public":
      return errorResponse(
        409,
        "this role is public: grant it by adding the person to your role set",
      );
    case "not-member":
      return errorResponse(422, "not a member of the community");
  }
}

/**
 * `DELETE /api/community/roles/<id>/holders/<pubkey>` (moderator): withdraw
 * a grant of a private role.
 */
async function deleteHolder(
  node: Node,
  request: Request,
  id: string,
  pubkey: string,
): Promise<Response> {
  const authorized = await authorizeModerator(node, request, NO_BODY, false);
  if (authorized instanceof Response) return authorized;
  if (!HEX64.test(pubkey ?? "")) {
    throw new HttpError(400, "not a hex public key");
  }
  const call = callOf(node, request, authorized, null);
  return await node.discussions.revokeRole(id, pubkey, call)
    ? noContent()
    : errorResponse(404, "no such grant");
}
