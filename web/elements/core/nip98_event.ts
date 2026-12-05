/**
 * The NIP-98 authorization event and header, without signing: shared by
 * `nip98.ts` and `viewer.ts`, which `nip98.ts` imports. Contract:
 * `docs/SITES.md`, 2.15.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import { sha256Hex } from "../../src/lib/hash.ts";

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
