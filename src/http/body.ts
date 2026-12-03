/**
 * Reading request bodies: once, with a size limit, as bytes or as a JSON
 * object. Bodies of routes that need them are read here and the bytes are
 * handed on, so that NIP-98 can hash them without reading the stream twice.
 * @module
 */
import { HttpError } from "./respond.ts";

/** Largest JSON body the API accepts, in bytes. */
export const MAX_JSON_BODY = 64 * 1024;

/** Largest SPARQL query the endpoint accepts, in bytes. */
export const MAX_QUERY = 64 * 1024;

/** An empty body, for requests that have none. */
export const NO_BODY = new Uint8Array(0);

/**
 * Read the whole body of a request, refusing bodies larger than `limit`.
 *
 * @throws {HttpError} 413 when the body is larger than `limit`.
 */
export async function readBody(
  request: Request,
  limit: number,
): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > limit) {
    throw new HttpError(413, "request body too large");
  }
  if (request.body === null) return NO_BODY;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new HttpError(413, "request body too large");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Decode a body as UTF-8 without loss: invalid bytes are refused rather than
 * replaced, and a byte order mark is kept (and so refused by JSON). The text
 * encodes back to exactly these bytes, which a moderation log entry needs:
 * its `body` is the request body verbatim, matching the signed payload hash
 * (`docs/SITES.md`, 2.11).
 *
 * @throws {HttpError} 400 when the bytes are not UTF-8.
 */
export function decodeUtf8Exact(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new HttpError(400, "the body must be UTF-8");
  }
}

/**
 * Parse a body as a JSON object.
 *
 * @throws {HttpError} 400 when the body is not UTF-8 or not a JSON object.
 */
export function parseJsonObject(
  body: Uint8Array | string,
): Record<string, unknown> {
  const text = typeof body === "string" ? body : decodeUtf8Exact(body);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body must be JSON");
  }
  if (!isRecord(value)) {
    throw new HttpError(400, "the body must be a JSON object");
  }
  return value;
}

/** Whether a parsed JSON value is a plain object (not an array or null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
