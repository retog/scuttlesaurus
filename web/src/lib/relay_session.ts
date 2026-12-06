/**
 * A short-lived connection to one relay, for a task that is done when its
 * answers are in: reading stored events until `EOSE`, publishing events and
 * collecting their `OK`, and authenticating with NIP-42 when the relay asks.
 * Unlike `relay.ts` (the shared, lasting connection to the node's own relay)
 * it works with any relay and does not reconnect.
 *
 * Used to read private messages from the relays a person lists for them
 * (`lib/messages.ts`) and by `<ss-message>` to send gift wraps. Contract:
 * `docs/MESSAGES.md`.
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import type { Filter } from "@nostr/tools/filter";

/** Kind of an authentication event (NIP-42). */
export const AUTH_KIND = 22242;
/** Default wait for the connection and for each answer. */
export const SESSION_TIMEOUT_MS = 15_000;

/** Signs the authentication event. */
export type AuthSigner = (template: EventTemplate) => Promise<Event>;

/** A relay's answer to an event or an authentication. */
export interface RelayAnswer {
  ok: boolean;
  /** The relay's message, or why there is no answer. */
  message: string;
}

/** What a stored-events request gave. */
export interface FetchResult {
  events: Event[];
  /** Why the relay closed the request (`CLOSED`), or that it did not end. */
  closed?: string;
}

let counter = 0;

/** One connection; see the module documentation. */
export class RelaySession {
  readonly #ws: WebSocket;
  #open = false;
  #ended?: string;
  #challenge?: string;
  #challengeWaiters: (() => void)[] = [];
  #answers = new Map<string, (answer: RelayAnswer) => void>();
  #requests = new Map<string, {
    events: Map<string, Event>;
    done: (closed?: string) => void;
  }>();
  #authenticated?: Promise<RelayAnswer>;

  private constructor(readonly url: string, ws: WebSocket) {
    this.#ws = ws;
  }

  /** Connect to `url`; rejects when that fails within `timeoutMs`. */
  static open(
    url: string,
    timeoutMs = SESSION_TIMEOUT_MS,
  ): Promise<RelaySession> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        reject(new Error(`${url} could not be reached`));
        return;
      }
      const session = new RelaySession(url, ws);
      const timer = setTimeout(() => {
        reject(new Error(`${url} could not be reached`));
        session.close();
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        session.#open = true;
        resolve(session);
      };
      ws.onerror = () => {
        if (session.#open) return;
        clearTimeout(timer);
        reject(new Error(`${url} could not be reached`));
      };
      ws.onclose = () => session.#end(`The connection to ${url} closed`);
      ws.onmessage = (message) => session.#receive(message.data);
    });
  }

  #end(reason: string): void {
    if (this.#ended) return;
    this.#ended = reason;
    for (const wake of this.#challengeWaiters.splice(0)) wake();
    for (const answer of this.#answers.values()) {
      answer({ ok: false, message: reason });
    }
    this.#answers.clear();
    for (const request of this.#requests.values()) request.done(reason);
    this.#requests.clear();
  }

  #send(message: unknown[]): boolean {
    if (this.#ended || this.#ws.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(message));
    return true;
  }

  #receive(raw: unknown): void {
    let data: unknown;
    try {
      data = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    const [type, a, b, c] = data;
    if (type === "AUTH" && typeof a === "string") {
      this.#challenge = a;
      for (const wake of this.#challengeWaiters.splice(0)) wake();
    } else if (type === "OK" && typeof a === "string") {
      const answer = this.#answers.get(a);
      this.#answers.delete(a);
      answer?.({ ok: b === true, message: typeof c === "string" ? c : "" });
    } else if (type === "EVENT" && typeof a === "string") {
      const event = b as Event;
      if (event && typeof event.id === "string") {
        this.#requests.get(a)?.events.set(event.id, event);
      }
    } else if (type === "EOSE" && typeof a === "string") {
      this.#requests.get(a)?.done();
    } else if (type === "CLOSED" && typeof a === "string") {
      this.#requests.get(a)?.done(typeof b === "string" ? b : "closed");
    }
  }

  /** Send `event` (or an `AUTH` event) and wait for its `OK`. */
  #await(message: unknown[], id: string, timeoutMs: number) {
    return new Promise<RelayAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.#answers.delete(id);
        resolve({ ok: false, message: `${this.url} did not answer in time` });
      }, timeoutMs);
      this.#answers.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      if (!this.#send(message)) {
        this.#answers.get(id)?.({
          ok: false,
          message: this.#ended ?? `Not connected to ${this.url}`,
        });
      }
    });
  }

  /** Publish `event`; resolves to the relay's answer (never rejects). */
  publish(event: Event, timeoutMs = SESSION_TIMEOUT_MS): Promise<RelayAnswer> {
    return this.#await(["EVENT", event], event.id, timeoutMs);
  }

  /**
   * The stored events matching `filters`, until `EOSE`. `closed` is set when
   * the relay closed the request (its reason), the time ran out or the
   * connection ended; the events received until then are kept.
   */
  fetch(
    filters: Filter[],
    timeoutMs = SESSION_TIMEOUT_MS,
  ): Promise<FetchResult> {
    const id = `q${++counter}`;
    return new Promise((resolve) => {
      const events = new Map<string, Event>();
      const timer = setTimeout(
        () => finish(`${this.url} did not finish in time`),
        timeoutMs,
      );
      const finish = (closed?: string) => {
        if (!this.#requests.delete(id)) return;
        clearTimeout(timer);
        if (closed === undefined) this.#send(["CLOSE", id]);
        resolve({ events: [...events.values()], closed });
      };
      this.#requests.set(id, { events, done: finish });
      if (!this.#send(["REQ", id, ...filters])) {
        finish(this.#ended ?? `Not connected to ${this.url}`);
      }
    });
  }

  /**
   * Authenticate (NIP-42) with the challenge the relay sent, waiting for one
   * if none came yet. Done once per session; later calls share the answer.
   */
  authenticate(
    sign: AuthSigner,
    timeoutMs = SESSION_TIMEOUT_MS,
  ): Promise<RelayAnswer> {
    this.#authenticated ??= (async () => {
      if (!this.#challenge) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, timeoutMs);
          this.#challengeWaiters.push(() => {
            clearTimeout(timer);
            done();
          });
        });
      }
      const challenge = this.#challenge;
      if (!challenge) {
        return {
          ok: false,
          message: this.#ended ?? `${this.url} did not ask to authenticate`,
        };
      }
      const auth = await sign({
        kind: AUTH_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["relay", this.url], ["challenge", challenge]],
        content: "",
      });
      return await this.#await(["AUTH", auth], auth.id, timeoutMs);
    })();
    return this.#authenticated;
  }

  /** Close the connection. */
  close(): void {
    this.#end("closed");
    try {
      this.#ws.close();
    } catch {
      // closed already
    }
  }
}

/** Whether a refusal asks for authentication (NIP-42). */
export function needsAuth(message: string | undefined): boolean {
  return message?.startsWith("auth-required:") ?? false;
}
