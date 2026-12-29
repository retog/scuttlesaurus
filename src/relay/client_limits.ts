/**
 * What one client address may do on the relay at the same time, shared by all
 * its connections: how many connections it holds, how many Nostr Connect
 * recipients it asks the replay buffer to keep, and how fast it may send
 * Nostr Connect events from outside the graph.
 *
 * A limit per connection is no limit, since a client can open more
 * connections; a limit per address at least makes a flood need many
 * addresses. See `src/client_address.ts` for what an address is.
 *
 * @module
 */
import { UNKNOWN_CLIENT } from "../client_address.ts";
import {
  MESSAGE_BURST,
  MESSAGE_PER_SECOND,
  NOSTR_CONNECT_BURST,
  NOSTR_CONNECT_PER_SECOND,
} from "./protocol.ts";

/** Most simultaneous connections from one address. */
export const MAX_CONNECTIONS_PER_CLIENT = 20;
/** Most Nostr Connect recipients one address can ask the buffer to keep. */
export const MAX_WATCHED_PER_CLIENT = 32;

/** A token bucket: `burst` at once, then `perSecond`. */
class TokenBucket {
  #tokens: number;
  #refilled: number;

  constructor(
    readonly burst: number,
    readonly perSecond: number,
    readonly now: () => number,
  ) {
    this.#tokens = burst;
    this.#refilled = now();
  }

  take(): boolean {
    const now = this.now();
    this.#tokens = Math.min(
      this.burst,
      this.#tokens + (now - this.#refilled) / 1000 * this.perSecond,
    );
    this.#refilled = now;
    if (this.#tokens < 1) return false;
    this.#tokens--;
    return true;
  }

  /** Whether the bucket is surely full again. */
  get full(): boolean {
    return this.now() - this.#refilled > this.burst / this.perSecond * 1000;
  }
}

/** The shared allowance of one client address. */
export class ClientLimits {
  /** Open connections. */
  connections = 0;
  /**
   * Open connections authenticated (NIP-42) as the owner or a member of the
   * community. While there is one, the address's Nostr Connect events are not
   * counted: a member's own browser exchanges them with their signer app, under
   * a connection key of its own that is never in the graph (opening a mailbox
   * asks for two decryptions per gift wrap), and the signer app's answers often
   * come from the same address.
   */
  members = 0;
  /** Recipients its connections currently watch. */
  watched = 0;
  readonly #connect: TokenBucket;
  readonly #messages: TokenBucket;

  constructor(now: () => number = Date.now) {
    this.#connect = new TokenBucket(
      NOSTR_CONNECT_BURST,
      NOSTR_CONNECT_PER_SECOND,
      now,
    );
    this.#messages = new TokenBucket(MESSAGE_BURST, MESSAGE_PER_SECOND, now);
  }

  /**
   * Whether one more Nostr Connect event may be sent now: always while a
   * connection of this address is authenticated as a member, otherwise by the
   * token bucket.
   */
  takeConnectToken(): boolean {
    return this.members > 0 || this.#connect.take();
  }

  /**
   * Whether one more gift wrap may be sent now by a connection that is not
   * authenticated as a member (token bucket).
   */
  takeMessageToken(): boolean {
    return this.#messages.take();
  }

  /** Whether the buckets are full again, so the entry can be forgotten. */
  get idle(): boolean {
    return this.connections === 0 && this.watched === 0 && this.members === 0 &&
      this.#connect.full && this.#messages.full;
  }
}

/** The limits of every address that has, or recently had, a connection. */
export class ClientLimitsTable {
  readonly #byAddress = new Map<string, ClientLimits>();

  /**
   * The limits for a new connection from `address`, or `undefined` when the
   * address already holds {@link MAX_CONNECTIONS_PER_CLIENT}. Call
   * {@link release} when the connection ends. An unknown address (a handler
   * called without connection information) gets limits of its own.
   */
  admit(address: string): ClientLimits | undefined {
    if (address === UNKNOWN_CLIENT) {
      const own = new ClientLimits();
      own.connections = 1;
      return own;
    }
    this.#forgetIdle();
    let limits = this.#byAddress.get(address);
    if (!limits) {
      limits = new ClientLimits();
      this.#byAddress.set(address, limits);
    }
    if (limits.connections >= MAX_CONNECTIONS_PER_CLIENT) return undefined;
    limits.connections++;
    return limits;
  }

  /** A connection admitted with these limits has ended. */
  release(limits: ClientLimits): void {
    limits.connections = Math.max(0, limits.connections - 1);
  }

  /** Number of addresses remembered. */
  get size(): number {
    return this.#byAddress.size;
  }

  #forgetIdle(): void {
    if (this.#byAddress.size < 1000) return;
    for (const [address, limits] of this.#byAddress) {
      if (limits.idle) this.#byAddress.delete(address);
    }
  }
}
