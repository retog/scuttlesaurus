/**
 * Wire-level rules of the relay: the limits advertised in NIP-11, parsing of
 * client frames (NIP-01) and validation of subscription ids, filters and
 * events. Everything here is a pure function; the connection logic lives in
 * `connection.ts`.
 * @module
 */
import type { Filter } from "@nostr/tools/filter";
import { validateEvent, verifyEvent } from "@nostr/tools/pure";
import type { NostrEvent } from "../types.ts";

/** Largest accepted text frame, in bytes (NIP-11 `max_message_length`). */
export const MAX_MESSAGE_BYTES = 128 * 1024;
/** Open subscriptions per connection (NIP-11 `max_subscriptions`). */
export const MAX_SUBSCRIPTIONS = 20;
/** Filters per REQ or COUNT (NIP-11 `max_filters`). */
export const MAX_FILTERS = 10;
/** Longest subscription id (NIP-11 `max_subid_length`). */
export const MAX_SUBID_LENGTH = 64;
/** Bytes queued on a socket beyond which the client is dropped as too slow. */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Kind of the NIP-46 (Nostr Connect) request and response events. */
export const NOSTR_CONNECT_KIND = 24133;
/** Largest accepted Nostr Connect event, serialized, in bytes. */
export const MAX_NOSTR_CONNECT_BYTES = 64 * 1024;
/** Most `p` tags on a Nostr Connect event; NIP-46 uses exactly one. */
export const MAX_NOSTR_CONNECT_RECIPIENTS = 4;
/** Nostr Connect events one connection may send from outside the graph at once. */
export const NOSTR_CONNECT_BURST = 30;
/** How many more such events the connection may send per second after that. */
export const NOSTR_CONNECT_PER_SECOND = 2;
/**
 * Nostr Connect events an address may send at once while one of its
 * connections is authenticated as the owner or a member: their own browser
 * opening the mailbox asks the signer app for two decryptions per gift wrap.
 */
export const MEMBER_NOSTR_CONNECT_BURST = 300;
/** How many more per second after that, for such an address. */
export const MEMBER_NOSTR_CONNECT_PER_SECOND = 20;

/** Kind of the NIP-42 authentication event. */
export const AUTH_KIND = 22242;
/** How far an authentication event's `created_at` may be from the clock. */
export const AUTH_WINDOW_SECONDS = 10 * 60;
/** Gift wraps a client address may send unauthenticated at once (NIP-59). */
export const MESSAGE_BURST = 20;
/** How many more it may send per second after that: one every six seconds. */
export const MESSAGE_PER_SECOND = 1 / 6;

const MACHINE_PREFIXES = [
  "duplicate:",
  "blocked:",
  "invalid:",
  "error:",
  "rate-limited:",
  "auth-required:",
  "restricted:",
  "pow:",
];

/** Result of reading one client frame. */
export type FrameResult =
  | { ok: true; parts: unknown[] }
  | { ok: false; notice: string };

/**
 * Parses a client frame into its JSON array. Only text frames of at most
 * {@link MAX_MESSAGE_BYTES} bytes holding a JSON array are accepted (NIP-01).
 */
export function parseFrame(data: unknown): FrameResult {
  if (typeof data !== "string") {
    return fail("only text frames are supported");
  }
  if (
    data.length > MAX_MESSAGE_BYTES ||
    new TextEncoder().encode(data).byteLength > MAX_MESSAGE_BYTES
  ) {
    return fail("message is larger than 128 KiB");
  }
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return fail("message is not valid JSON");
  }
  if (!Array.isArray(value)) {
    return fail("message must be a JSON array");
  }
  return { ok: true, parts: value };
}

function fail(notice: string): FrameResult {
  return { ok: false, notice };
}

/** Whether a value is a JSON object (not an array, not null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value can be used as a subscription id (NIP-01). */
export function isSubscriptionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= MAX_SUBID_LENGTH;
}

/** Whether a value is a lowercase 64-character hex event id. */
export function isEventId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * The id of an event-shaped value if it is usable, else undefined. Used to
 * decide whether a rejected EVENT can be answered with `OK`.
 */
export function eventIdOf(value: unknown): string | undefined {
  return isRecord(value) && isEventId(value.id) ? value.id : undefined;
}

/**
 * Parses the filters of a REQ or COUNT message. Returns the error text (without
 * any machine prefix) when there are none, too many, or one is not an object.
 */
export function parseFilters(
  values: unknown[],
): { filters: Filter[] } | { error: string } {
  if (values.length === 0) {
    return { error: "at least one filter is required" };
  }
  if (values.length > MAX_FILTERS) {
    return { error: `at most ${MAX_FILTERS} filters are allowed` };
  }
  const filters: Filter[] = [];
  for (const value of values) {
    if (!isRecord(value)) {
      return { error: "each filter must be a JSON object" };
    }
    filters.push(value as Filter);
  }
  return { filters };
}

/**
 * Returns the filter with its `limit` lowered to `maxLimit` when it asks for
 * more. A filter without a limit is returned unchanged; the store applies its
 * default.
 */
export function clampLimit(filter: Filter, maxLimit: number): Filter {
  return typeof filter.limit === "number" && filter.limit > maxLimit
    ? { ...filter, limit: maxLimit }
    : filter;
}

/**
 * Prefixes a rejection reason with `invalid: ` unless it already starts with
 * one of the machine-readable prefixes of NIP-01 (`duplicate:`, `blocked:`,
 * `invalid:`, `error:`, `rate-limited:`).
 */
export function withMachinePrefix(reason: string): string {
  return MACHINE_PREFIXES.some((prefix) => reason.startsWith(prefix))
    ? reason
    : `invalid: ${reason}`;
}

/**
 * Checks that a value is a well-formed event with a valid signature (NIP-01,
 * `validateEvent` and `verifyEvent`). The error text is for the client.
 */
export function parseSignedEvent(
  value: unknown,
): { event: NostrEvent } | { error: string } {
  if (!isRecord(value) || !validateEvent(value)) {
    return { error: "malformed event" };
  }
  if (typeof value.id !== "string" || typeof value.sig !== "string") {
    return { error: "malformed event" };
  }
  const event = value as NostrEvent;
  let valid: boolean;
  try {
    valid = verifyEvent(event);
  } catch {
    valid = false;
  }
  return valid ? { event } : { error: "id or signature does not verify" };
}

/**
 * Why `event` cannot be relayed as a NIP-46 Nostr Connect message from an
 * arbitrary author, or `undefined` when it can: it must be of kind 24133,
 * carry at least one `p` tag with a valid hex pubkey (the recipient), at most
 * {@link MAX_NOSTR_CONNECT_RECIPIENTS} `p` tags, and be at most
 * {@link MAX_NOSTR_CONNECT_BYTES} serialized. The text is for the client.
 * Signature and shape are checked elsewhere ({@link parseSignedEvent}).
 */
export function nostrConnectProblem(event: NostrEvent): string | undefined {
  if (event.kind !== NOSTR_CONNECT_KIND) return "not a Nostr Connect event";
  const addressed = event.tags.some((tag) =>
    tag[0] === "p" && typeof tag[1] === "string" &&
    /^[0-9a-f]{64}$/.test(tag[1])
  );
  if (!addressed) {
    return "a Nostr Connect event needs a p tag with the recipient's pubkey";
  }
  if (
    event.tags.filter((tag) => tag[0] === "p").length >
      MAX_NOSTR_CONNECT_RECIPIENTS
  ) {
    return `a Nostr Connect event may have at most ${MAX_NOSTR_CONNECT_RECIPIENTS} p tags`;
  }
  if (
    new TextEncoder().encode(JSON.stringify(event)).byteLength >
      MAX_NOSTR_CONNECT_BYTES
  ) {
    return "a Nostr Connect event must be at most 64 KiB";
  }
  return undefined;
}

/**
 * Why `event` does not authenticate this connection (NIP-42), or `undefined`
 * when it does: kind 22242, a `challenge` tag equal to `challenge`, a
 * `created_at` within {@link AUTH_WINDOW_SECONDS} of `nowSeconds`, and a
 * `relay` tag whose URL has the host name `host`. The signature
 * is checked elsewhere ({@link parseSignedEvent}).
 */
export function authProblem(
  event: NostrEvent,
  challenge: string | undefined,
  host: string,
  nowSeconds: number,
): string | undefined {
  if (event.kind !== AUTH_KIND) return "not an authentication event";
  if (challenge === undefined) return "no challenge was sent";
  const tag = (name: string) =>
    event.tags.find((t) => t[0] === name && typeof t[1] === "string")?.[1];
  if (tag("challenge") !== challenge) return "the challenge does not match";
  if (Math.abs(event.created_at - nowSeconds) > AUTH_WINDOW_SECONDS) {
    return "created_at is too far from the relay's clock";
  }
  let relayHost: string | undefined;
  try {
    relayHost = new URL(tag("relay") ?? "").hostname;
  } catch {
    relayHost = undefined;
  }
  if (relayHost?.toLowerCase() !== host.toLowerCase()) {
    return "the relay tag does not name this relay";
  }
  return undefined;
}

/** The message of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
