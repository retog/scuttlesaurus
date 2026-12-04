/// <reference lib="deno.ns" />
/**
 * A NIP-01 relay in the test process (test-only): `Deno.serve` with
 * WebSockets on a random local port. It stores what it is given without
 * checking signatures, so tests can make it deliver forged events.
 *
 * @module
 */
import { matchFilter } from "@nostr/tools/filter";
import type { Filter } from "@nostr/tools/filter";
import type { Event } from "@nostr/tools/core";

/** Options of {@link startFakeRelay}. */
export interface FakeRelayOptions {
  /**
   * The answer to `EVENT`: `[ok, message]`, or `null` for no answer, or a
   * promise of either (a late answer). Default `[true, ""]`.
   */
  answer?: (
    event: Event,
  ) => [boolean, string] | null | Promise<[boolean, string] | null>;
  /** Never send `EOSE`. */
  noEose?: boolean;
  /** Milliseconds to wait before `EOSE` of a `REQ` with these filters (default none). */
  eoseDelay?: (filters: Filter[]) => number;
}

/** A running fake relay. */
export interface FakeRelay {
  /** `ws://127.0.0.1:<port>/` */
  url: string;
  /** Everything stored, also forged events put there by a test. */
  events: unknown[];
  /** Every `REQ` received: its filters. */
  requests: Filter[][];
  /** Every event received with `EVENT`. */
  published: Event[];
  options: FakeRelayOptions;
  close(): Promise<void>;
}

/** Start a fake relay. */
export function startFakeRelay(options: FakeRelayOptions = {}): FakeRelay {
  const sockets = new Set<WebSocket>();
  const subs = new Map<WebSocket, Map<string, Filter[]>>();
  const relay: FakeRelay = {
    url: "",
    events: [],
    requests: [],
    published: [],
    options,
    close: async () => {
      for (const socket of sockets) {
        try {
          socket.close();
        } catch {
          // closed
        }
      }
      await server.shutdown();
    },
  };
  const matches = (filters: Filter[], value: unknown) =>
    filters.some((f) => matchFilter(f, value as Event));
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (request) => {
      if (request.headers.get("upgrade") !== "websocket") {
        return new Response("fake relay", { status: 200 });
      }
      const { socket, response } = Deno.upgradeWebSocket(request);
      sockets.add(socket);
      subs.set(socket, new Map());
      const send = (message: unknown[]) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(message));
        }
      };
      socket.onclose = () => {
        sockets.delete(socket);
        subs.delete(socket);
      };
      socket.onmessage = (message) => {
        const data = JSON.parse(String(message.data)) as unknown[];
        if (data[0] === "REQ") {
          const id = data[1] as string;
          const filters = data.slice(2) as Filter[];
          relay.requests.push(filters);
          subs.get(socket)?.set(id, filters);
          for (const filter of filters) {
            const found = relay.events
              .filter((e) => matchFilter(filter, e as Event))
              .sort((a, b) => (b as Event).created_at - (a as Event).created_at)
              .slice(0, filter.limit ?? Infinity);
            for (const event of found) send(["EVENT", id, event]);
          }
          if (!relay.options.noEose) {
            const delay = relay.options.eoseDelay?.(filters) ?? 0;
            if (delay > 0) setTimeout(() => send(["EOSE", id]), delay);
            else send(["EOSE", id]);
          }
        } else if (data[0] === "CLOSE") {
          subs.get(socket)?.delete(data[1] as string);
        } else if (data[0] === "EVENT") {
          const event = data[1] as Event;
          relay.published.push(event);
          const given = (relay.options.answer ?? (() => [true, ""]))(event);
          if (given instanceof Promise) {
            given.then((answer) => accept(event, answer));
          } else accept(event, given);
        }
      };
      const accept = (event: Event, answer: [boolean, string] | null) => {
        if (answer?.[0] && !answer[1].startsWith("pending:")) {
          relay.events.push(event);
          for (const [other, list] of subs) {
            for (const [id, filters] of list) {
              if (matches(filters, event)) {
                if (other.readyState === WebSocket.OPEN) {
                  other.send(JSON.stringify(["EVENT", id, event]));
                }
              }
            }
          }
        }
        if (answer) send(["OK", event.id, answer[0], answer[1]]);
      };
      return response;
    },
  );
  relay.url = `ws://127.0.0.1:${server.addr.port}/`;
  return relay;
}
