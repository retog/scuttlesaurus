/**
 * A small NIP-01 relay connection for the library: subscriptions that
 * survive reconnects, and one-shot fetches until `EOSE`. Used by `live` of
 * `<ss-feed>` (the one use of the relay by a site content element,
 * `docs/SITES.md`, 2.7) and, on-site, to read the viewer's profile from the
 * node's relay. Discussion elements may use it for their relays.
 *
 * The connection opens on the first subscription and closes when the last
 * one ends. Events are handed over as received; callers that use their
 * content verify them (`verifyEvent`).
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";

export type { Event, Filter };

interface Subscription {
  filters: Filter[];
  onEvent: (event: Event) => void;
  onEose?: () => void;
  onClosed?: (reason: string) => void;
}

let counter = 0;

/** One relay. Use {@link relaySocket} to share connections. */
export class RelaySocket {
  #socket?: WebSocket;
  #subscriptions = new Map<string, Subscription>();
  #attempts = 0;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(readonly url: string) {}

  #send(message: unknown[]): void {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify(message));
    }
  }

  #connect(): void {
    if (this.#socket && this.#socket.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.#timer);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.#retry();
      return;
    }
    this.#socket = ws;
    ws.onopen = () => {
      this.#attempts = 0;
      for (const [id, sub] of this.#subscriptions) {
        this.#send(["REQ", id, ...sub.filters]);
      }
    };
    ws.onmessage = (message) => {
      let data: unknown;
      try {
        data = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      const [type, id, payload] = data as [string, string, unknown];
      const sub = this.#subscriptions.get(id);
      if (!sub) return;
      if (type === "EVENT" && payload && typeof payload === "object") {
        sub.onEvent(payload as Event);
      } else if (type === "EOSE") sub.onEose?.();
      else if (type === "CLOSED") {
        this.#subscriptions.delete(id);
        sub.onClosed?.(String(payload ?? "closed by relay"));
      }
    };
    ws.onclose = () => {
      if (this.#socket !== ws) return;
      this.#socket = undefined;
      this.#retry();
    };
    ws.onerror = () => {};
  }

  #retry(): void {
    if (this.#subscriptions.size === 0) return;
    this.#attempts++;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.#attempts, 6));
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  /** Keep a subscription; returns the function that ends it. */
  subscribe(
    filters: Filter[],
    onEvent: (event: Event) => void,
    options: { onEose?: () => void; onClosed?: (reason: string) => void } = {},
  ): () => void {
    const id = `ss${++counter}`;
    this.#subscriptions.set(id, { filters, onEvent, ...options });
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#send(["REQ", id, ...filters]);
    } else this.#connect();
    return () => {
      if (!this.#subscriptions.delete(id)) return;
      this.#send(["CLOSE", id]);
      if (this.#subscriptions.size === 0) {
        clearTimeout(this.#timer);
        this.#socket?.close();
        this.#socket = undefined;
      }
    };
  }

  /** The stored events matching `filters`, until `EOSE` or `timeoutMs`. */
  fetch(filters: Filter[], timeoutMs = 8_000): Promise<Event[]> {
    return new Promise((resolve) => {
      const events = new Map<string, Event>();
      const finish = () => {
        clearTimeout(timer);
        close();
        resolve([...events.values()]);
      };
      const timer = setTimeout(finish, timeoutMs);
      const close = this.subscribe(
        filters,
        (event) => events.set(event.id, event),
        { onEose: finish, onClosed: finish },
      );
    });
  }
}

const sockets = new Map<string, RelaySocket>();

/** The shared connection to `url`. */
export function relaySocket(url: string): RelaySocket {
  let socket = sockets.get(url);
  if (!socket) sockets.set(url, socket = new RelaySocket(url));
  return socket;
}
