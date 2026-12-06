/**
 * The API of the mailboxes of private messages: how much of the caller's
 * mailbox is used, and erasing gift wraps from it. Contract:
 * `docs/MESSAGES.md`, "API".
 *
 * Both endpoints need NIP-98 signed by the owner of the mailbox; the body of
 * `POST` must be covered by a `payload` tag.
 * @module
 */
import type { Node } from "../types.ts";
import { authorizeSigner } from "./nip98.ts";
import {
  decodeUtf8Exact,
  MAX_JSON_BODY,
  NO_BODY,
  parseJsonObject,
  readBody,
} from "./body.ts";
import { HttpError, jsonResponse, methodNotAllowed } from "./respond.ts";

const HEX64 = /^[0-9a-f]{64}$/;
/** Most ids erased with one request. */
export const MAX_ERASE_IDS = 500;

type Endpoint = (node: Node, request: Request) => Promise<Response>;

const ROUTES = new Map<string, Partial<Record<string, Endpoint>>>([
  ["/api/messages/mailbox", { GET: getMailbox }],
  ["/api/messages/erase", { POST: postErase }],
]);

/**
 * Answer a request for one of the endpoints of this module, or return
 * undefined when the path is not one of them.
 */
export function handleMessagesApi(
  node: Node,
  request: Request,
  path: string,
): Promise<Response> | undefined {
  const methods = ROUTES.get(path);
  if (methods === undefined) return undefined;
  const endpoint = methods[request.method];
  if (endpoint === undefined) {
    return Promise.resolve(methodNotAllowed(Object.keys(methods)));
  }
  return endpoint(node, request);
}

/** Whether `pubkey` has a mailbox on the node: the owner and the members. */
function hasMailbox(node: Node, pubkey: string): boolean {
  const config = node.configManager.config;
  return config.messages.enabled && config.owner !== undefined &&
    node.community.isMember(pubkey);
}

/**
 * `GET /api/messages/mailbox` (anybody, NIP-98): whether the caller has a
 * mailbox here, and how much of it is used.
 */
async function getMailbox(node: Node, request: Request): Promise<Response> {
  const authorized = await authorizeSigner(
    request,
    node.configManager.config,
    NO_BODY,
  );
  if (authorized instanceof Response) return authorized;
  const usage = node.mailbox.usage(authorized.pubkey);
  return jsonResponse({
    mailbox: hasMailbox(node, authorized.pubkey),
    ...usage,
  });
}

/**
 * `POST /api/messages/erase` (anybody, NIP-98 with `payload`) with
 * `{ "ids": [hex, …] }`: erases those gift wraps from the caller's mailbox.
 * Answers `{ "erased": n }`.
 */
async function postErase(node: Node, request: Request): Promise<Response> {
  const body = await readBody(request, MAX_JSON_BODY);
  const text = decodeUtf8Exact(body);
  const authorized = await authorizeSigner(
    request,
    node.configManager.config,
    body,
    { requirePayload: true },
  );
  if (authorized instanceof Response) return authorized;
  const ids = parseJsonObject(text).ids;
  if (
    !Array.isArray(ids) || ids.length > MAX_ERASE_IDS ||
    !ids.every((id) => typeof id === "string" && HEX64.test(id))
  ) {
    throw new HttpError(
      400,
      `ids must be a list of at most ${MAX_ERASE_IDS} hex event ids`,
    );
  }
  const erased = await node.mailbox.erase(authorized.pubkey, ids as string[]);
  return jsonResponse({ erased });
}
