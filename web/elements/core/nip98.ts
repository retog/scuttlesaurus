/**
 * NIP-98 for the node's API, as the library calls it. Contract:
 * `docs/SITES.md`, 2.15 ("Moderator" and "caller" authorization; the
 * `payload` tag is required for requests with a body).
 *
 * Unlike `web/src/lib/auth.ts` of the web client, which signs only when the
 * session already can, {@link nodeRequest} asks for a viewer who can sign
 * and opens the sign-in dialog when there is none (2.4, "Session"). The URL
 * is always absolute (the node of an element may be another origin than the
 * page), and every request with a body, even an empty one, carries the
 * `payload` tag with the hex SHA-256 of the exact body text.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import { sha256Hex } from "../../src/lib/hash.ts";
import { signEvent } from "./viewer.ts";

/** The kind of HTTP authorization events (NIP-98). */
export const HTTP_AUTH_KIND = 27235;

/**
 * The unsigned NIP-98 event for `method` on the absolute `url`. With a `body`
 * (`undefined` means none) the `payload` tag holds its SHA-256.
 */
export function authorizationTemplate(
  url: string,
  method: string,
  body?: string,
  now: number = Math.floor(Date.now() / 1000),
): EventTemplate {
  const tags = [["u", url], ["method", method.toUpperCase()]];
  if (body !== undefined) tags.push(["payload", sha256Hex(body)]);
  return { kind: HTTP_AUTH_KIND, created_at: now, tags, content: "" };
}

/** `Nostr <base64 of the event's JSON>`, the value of `Authorization`. */
export function authorizationHeader(event: Event): string {
  const bytes = new TextEncoder().encode(JSON.stringify(event));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Nostr ${btoa(binary)}`;
}

/** Options of {@link nodeRequest}. */
export interface NodeRequestOptions {
  method?: string;
  /** A JSON body; sent as `application/json` and covered by `payload`. */
  json?: unknown;
  /** Signs the authorization; defaults to the viewer (opening the dialog if needed). */
  sign?: (template: EventTemplate) => Promise<Event>;
}

/**
 * Call `path` of the node's API with NIP-98 authorization by the viewer.
 * Resolves with the response whatever its status; rejects when nobody signs.
 */
export async function nodeRequest(
  node: string,
  path: string,
  options: NodeRequestOptions = {},
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const url = new URL(path, node).href;
  const body = options.json === undefined
    ? undefined
    : JSON.stringify(options.json);
  const sign = options.sign ?? signEvent;
  const event = await sign(authorizationTemplate(url, method, body));
  const headers: Record<string, string> = {
    authorization: authorizationHeader(event),
    accept: "application/json",
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  return await fetch(url, { method, headers, body });
}

/** The message of an error answer of the node (`{ error }`), else the status. */
export async function errorMessage(response: Response): Promise<string> {
  let text = "";
  try {
    text = await response.text();
    const value = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof value.error === "string") return value.error;
    if (typeof value.message === "string") return value.message;
  } catch {
    // not JSON
  }
  return text.trim().slice(0, 200) || `HTTP ${response.status}`;
}

/**
 * {@link nodeRequest} expecting success: resolves with the parsed JSON body
 * (`null` for 204), throws an `Error` with the node's message otherwise.
 */
export async function nodeCall<T = unknown>(
  node: string,
  path: string,
  options: NodeRequestOptions = {},
): Promise<T | null> {
  const response = await nodeRequest(node, path, options);
  if (!response.ok) {
    throw new NodeCallError(await errorMessage(response), response.status);
  }
  if (response.status === 204) {
    // Read to the end: cancelling shows a successful call as aborted.
    await response.arrayBuffer().catch(() => undefined);
    return null;
  }
  const text = await response.text();
  return text ? JSON.parse(text) as T : null;
}

/** A refused API call, with its status. */
export class NodeCallError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "NodeCallError";
  }
}
