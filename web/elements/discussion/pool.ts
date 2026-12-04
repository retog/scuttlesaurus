/**
 * The relay connections of the discussion elements: a minimal NIP-01 client
 * (`REQ`, `EOSE`, `CLOSE`, `CLOSED`, `EVENT`, `OK`) with one connection per
 * relay and a connection state per relay. Contract: `docs/SITES.md`, 2.12
 * (the state of `<ss-relays>` items), 2.13 ("Each event received", the
 * 5 second `EOSE` timeout) and 2.14 (outcomes of publishing).
 *
 * - Every event received is checked before it is handed over
 *   ({@link checkEvent}): at most 64 KiB serialized, a valid id and a valid
 *   signature. Callers add their own checks (a well-formed comment of the
 *   requested root, …).
 * - A connection opens on first use and closes when nothing uses it any more
 *   (no subscription, no fetch, no answer awaited, no {@link PoolRelay.hold}).
 *   Subscriptions survive reconnects.
 * - {@link PoolRelay.publish} reports `OK` answers, also late ones, and
 *   `unreachable` when the connection could not be opened or closed before
 *   the answer. Timeouts are the caller's (`publish.ts`).
 *
 * Isolation (2.13): the pool sends only what its caller gives it. Nothing in
 * this module forwards an event received from one relay to another.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";
import { getEventHash, verifyEvent } from "@nostr/tools/pure";

export type { Event, Filter };

/** The connection state of a relay (the field `state` of `<ss-relays>` items). */
export type ConnectionState = "connected" | "connecting" | "failed";

/** Largest event accepted, serialized (2.13). */
export const MAX_EVENT_BYTES = 64 * 1024;

/** How long a page waits for `EOSE` (2.13). */
export const EOSE_TIMEOUT_MS = 5_000;

const encoder = new TextEncoder();
/** Ids whose signature was verified already (the id is still recomputed). */
const verified = new Set<string>();

function isEventShape(value: unknown): value is Event {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return typeof e.id === "string" && typeof e.pubkey === "string" &&
    typeof e.sig === "string" && typeof e.kind === "number" &&
    typeof e.created_at === "number" && typeof e.content === "string" &&
    Array.isArray(e.tags) &&
    e.tags.every((t) =>
      Array.isArray(t) && t.every((v) => typeof v === "string")
    );
}

/** The largest `created_at` a `Date` can represent (8.64e15 ms). */
const MAX_CREATED_AT = 8.64e12;

/**
 * `value` as a verified event, or `undefined`: wrong shape, a `created_at`
 * that is not a whole number of seconds a `Date` can represent, larger than
 * 64 KiB serialized, an id that is not the hash of the event, or a signature
 * that does not verify.
 */
export function checkEvent(value: unknown): Event | undefined {
  if (!isEventShape(value)) return undefined;
  if (
    !Number.isSafeInteger(value.created_at) || value.created_at < 0 ||
    value.created_at > MAX_CREATED_AT
  ) return undefined;
  const event: Event = {
    id: value.id,
    pubkey: value.pubkey,
    created_at: value.created_at,
    kind: value.kind,
    tags: value.tags,
    content: value.content,
    sig: value.sig,
  };
  if (encoder.encode(JSON.stringify(event)).length > MAX_EVENT_BYTES) {
    return undefined;
  }
  let hash: string;
  try {
    hash = getEventHash(event);
  } catch {
    return undefined;
  }
  if (hash !== event.id) return undefined;
  const key = `${event.id}:${event.sig}`;
  if (verified.has(key)) return event;
  if (!verifyEvent(event)) return undefined;
  if (verified.size > 20_000) verified.clear();
  verified.add(key);
  return event;
}

/** Handlers of a subscription. */
export interface SubscriptionHandlers {
  /** A checked event. */
  onEvent: (event: Event) => void;
  onEose?: () => void;
  /** The relay ended the subscription (`CLOSED`). */
  onClosed?: (reason: string) => void;
  /** The connection failed or was lost (a subscription is sent again on reconnect). */
  onFailure?: () => void;
}

interface Sub extends SubscriptionHandlers {
  filters: Filter[];
}

/** What a relay answered to a published event. */
export interface OkAnswer {
  ok: boolean;
  message: string;
}

interface PendingPublish {
  event: Event;
  onAnswer: (answer: OkAnswer) => void;
  onUnreachable: () => void;
  sent: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/** How long an `OK` is waited for at all (late answers included). */
const ANSWER_WAIT_MS = 120_000;

let counter = 0;

/** One relay of the pool. */
export class PoolRelay {
  #ws?: WebSocket;
  #state: ConnectionState = "connecting";
  #subs = new Map<string, Sub>();
  #publishes = new Set<PendingPublish>();
  #holds = 0;
  #attempts = 0;
  #retryTimer?: ReturnType<typeof setTimeout>;
  #stateListeners = new Set<(state: ConnectionState) => void>();
  constructor(readonly url: string) {}

  /** The connection state. */
  get state(): ConnectionState {
    return this.#state;
  }

  /** Call `listener` on every change of {@link state}; returns the unsubscribe function. */
  onState(listener: (state: ConnectionState) => void): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  #setState(state: ConnectionState): void {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of [...this.#stateListeners]) listener(state);
  }

  #inUse(): boolean {
    return this.#subs.size > 0 || this.#publishes.size > 0 || this.#holds > 0;
  }

  #send(message: unknown[]): boolean {
    if (this.#ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.#ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  #connect(): void {
    if (this.#ws && this.#ws.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#setState("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.#failed();
      return;
    }
    this.#ws = ws;
    ws.onopen = () => {
      if (this.#ws !== ws) return;
      this.#attempts = 0;
      this.#setState("connected");
      for (const [id, sub] of this.#subs) {
        this.#send(["REQ", id, ...sub.filters]);
      }
      for (const pending of this.#publishes) {
        if (!pending.sent) pending.sent = this.#send(["EVENT", pending.event]);
      }
    };
    ws.onmessage = (message) => this.#receive(message.data);
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      // Answers that were awaited will not come over this connection.
      this.#failed();
    };
  }

  #failed(): void {
    this.#ws = undefined;
    this.#setState("failed");
    for (const pending of [...this.#publishes]) {
      this.#publishes.delete(pending);
      clearTimeout(pending.timer);
      pending.onUnreachable();
    }
    for (const sub of [...this.#subs.values()]) sub.onFailure?.();
    if (this.#subs.size === 0 && this.#holds === 0) return;
    this.#attempts++;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.#attempts, 6));
    this.#retryTimer = setTimeout(() => this.#connect(), delay);
  }

  #receive(data: unknown): void {
    let message: unknown;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!Array.isArray(message)) return;
    const [type, a, b, c] = message as unknown[];
    if (type === "EVENT" && typeof a === "string") {
      const sub = this.#subs.get(a);
      if (!sub) return;
      const event = checkEvent(b);
      if (event) sub.onEvent(event);
    } else if (type === "EOSE" && typeof a === "string") {
      this.#subs.get(a)?.onEose?.();
    } else if (type === "CLOSED" && typeof a === "string") {
      const sub = this.#subs.get(a);
      if (!sub) return;
      this.#subs.delete(a);
      sub.onClosed?.(typeof b === "string" ? b : "closed by relay");
      this.#closeIfUnused();
    } else if (type === "OK" && typeof a === "string") {
      for (const pending of [...this.#publishes]) {
        if (pending.event.id !== a) continue;
        this.#publishes.delete(pending);
        clearTimeout(pending.timer);
        pending.onAnswer({
          ok: b === true,
          message: typeof c === "string" ? c : "",
        });
      }
      this.#closeIfUnused();
    }
  }

  #closeIfUnused(): void {
    if (this.#inUse()) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }

  /** Keep a subscription; returns the function that ends it. */
  subscribe(filters: Filter[], handlers: SubscriptionHandlers): () => void {
    const id = `ss${++counter}`;
    this.#subs.set(id, { filters, ...handlers });
    if (!this.#send(["REQ", id, ...filters])) this.#connect();
    return () => {
      if (!this.#subs.delete(id)) return;
      this.#send(["CLOSE", id]);
      this.#closeIfUnused();
    };
  }

  /**
   * The events matching `filters` until `EOSE`, `CLOSED` or `timeoutMs`.
   * `eose` tells whether the relay finished in time.
   */
  fetch(
    filters: Filter[],
    timeoutMs = EOSE_TIMEOUT_MS,
  ): Promise<{ events: Event[]; eose: boolean }> {
    return new Promise((resolve) => {
      const events = new Map<string, Event>();
      let done = false;
      // Replaced once `subscribe` returns: it may report a failure before
      // that (a socket that cannot even be constructed), and is then ended
      // below.
      let close = () => {};
      const finish = (eose: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        close();
        resolve({ events: [...events.values()], eose });
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      close = this.subscribe(filters, {
        onEvent: (event) => events.set(event.id, event),
        onEose: () => finish(true),
        onClosed: () => finish(false),
        onFailure: () => finish(false),
      });
      if (done) close();
    });
  }

  /**
   * Send `event`. `onAnswer` receives the `OK` answer, whenever it comes;
   * `onUnreachable` is called when the connection could not be opened or
   * closed before the answer. Returns a function that stops waiting.
   */
  publish(
    event: Event,
    onAnswer: (answer: OkAnswer) => void,
    onUnreachable: () => void,
  ): () => void {
    const pending: PendingPublish = {
      event,
      onAnswer,
      onUnreachable,
      sent: false,
      timer: setTimeout(() => stop(), ANSWER_WAIT_MS),
    };
    const stop = () => {
      if (!this.#publishes.delete(pending)) return;
      clearTimeout(pending.timer);
      this.#closeIfUnused();
    };
    this.#publishes.add(pending);
    pending.sent = this.#send(["EVENT", event]);
    if (!pending.sent) this.#connect();
    return stop;
  }

  /** Keep the connection open (to show its state); returns the release function. */
  hold(): () => void {
    this.#holds++;
    if (!this.#ws || this.#ws.readyState > WebSocket.OPEN) this.#connect();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds--;
      this.#closeIfUnused();
    };
  }

  /** Close the connection and forget everything (tests). */
  close(): void {
    this.#subs.clear();
    for (const pending of this.#publishes) clearTimeout(pending.timer);
    this.#publishes.clear();
    this.#holds = 0;
    this.#closeIfUnused();
  }
}

const relays = new Map<string, PoolRelay>();

/** The shared connection to `url` (normalized by the caller). */
export function poolRelay(url: string): PoolRelay {
  let relay = relays.get(url);
  if (!relay) relays.set(url, relay = new PoolRelay(url));
  return relay;
}

/** Close every connection of the pool (tests). */
export function closePool(): void {
  for (const relay of relays.values()) relay.close();
  relays.clear();
}

/**
 * Ask every relay of `urls` for `filters` (one page, 5 s `EOSE` timeout).
 * Returns per relay what it delivered and whether it sent `EOSE`.
 */
export async function fetchEach(
  urls: readonly string[],
  filters: Filter[],
  timeoutMs = EOSE_TIMEOUT_MS,
): Promise<Map<string, { events: Event[]; eose: boolean }>> {
  const answers = await Promise.all(
    urls.map(async (url) =>
      [url, await poolRelay(url).fetch(filters, timeoutMs)] as const
    ),
  );
  return new Map(answers);
}

/** Split `list` into batches of at most `size`. */
export function batches<T>(list: readonly T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** The newest event per author (and kind) among `events`. */
export function newestPerAuthor(events: Iterable<Event>): Map<string, Event> {
  const out = new Map<string, Event>();
  for (const event of events) {
    const have = out.get(event.pubkey);
    if (
      !have || event.created_at > have.created_at ||
      (event.created_at === have.created_at && event.id < have.id)
    ) out.set(event.pubkey, event);
  }
  return out;
}
