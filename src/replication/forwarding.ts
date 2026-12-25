/**
 * Which events the node forwards to their authors' relays after its relay
 * accepted them (`replication.forward`, `docs/ARCHITECTURE.md`,
 * "Publishing"), and a short memory of ids already sent out.
 *
 * Ephemeral events (NIP-01, kinds 20000–29999, such as Nostr Connect
 * requests) are never forwarded: they are meant for whoever is connected to
 * this relay now. They are not stored either, so the relay cannot answer a
 * resent copy as a duplicate the way it does for stored events; forwarding
 * them made a client that resends one in a loop push every copy to every
 * relay of its author, and relays rate-limit or ban a node for that.
 *
 * Stored events reach forwarding once already (a resent copy is a duplicate
 * and is not handed on). The id memory is defence in depth for the rare
 * event the store takes twice, and serves private-message delivery
 * (`src/messages/delivery.ts`), where nothing else stops a resent gift wrap.
 * @module
 */
import { isEphemeral } from "../store/event_triples.ts";
import type { Config, NostrEvent } from "../types.ts";

/** How long a sent id is remembered. */
export const RECENT_IDS_MS = 10 * 60 * 1000;
/** Most ids remembered; the oldest are dropped first. */
export const RECENT_IDS_SIZE = 10_000;

/** A clock that never goes backwards, in milliseconds. */
const monotonic = () => performance.now();

/**
 * Ids seen within the last {@link RECENT_IDS_MS}, at most
 * {@link RECENT_IDS_SIZE}, each with a value (such as the outcome of sending).
 */
export class RecentIds<T = true> {
  readonly #now: () => number;
  /** Id to when and what; insertion order is time order. */
  readonly #entries = new Map<string, { at: number; value: T }>();

  constructor(now: () => number = monotonic) {
    this.#now = now;
  }

  /** The value remembered for `id`, if it is still remembered. */
  get(id: string): T | undefined {
    this.#forget();
    return this.#entries.get(id)?.value;
  }

  /** Remember `id` with `value` from now on. */
  set(id: string, value: T): void {
    this.#forget();
    this.#entries.delete(id);
    this.#entries.set(id, { at: this.#now(), value });
    if (this.#entries.size > RECENT_IDS_SIZE) {
      this.#entries.delete(this.#entries.keys().next().value!);
    }
  }

  #forget(): void {
    const now = this.#now();
    for (const [id, { at }] of this.#entries) {
      if (now - at < RECENT_IDS_MS) break;
      this.#entries.delete(id);
    }
  }
}

/** Decides, per accepted event, whether it is forwarded now. */
export class ForwardGate {
  readonly #recent: RecentIds;

  constructor(now?: () => number) {
    this.#recent = new RecentIds(now);
  }

  /**
   * Whether `event` is to be forwarded under `policy` (`replication.forward`):
   * never an ephemeral kind, and not an id admitted within
   * {@link RECENT_IDS_MS}.
   */
  admit(
    event: NostrEvent,
    policy: Config["replication"]["forward"],
    owner: string | undefined,
  ): boolean {
    const wanted = policy === "all" ||
      (policy === "owner" && event.pubkey === owner);
    if (!wanted || isEphemeral(event.kind)) return false;
    if (this.#recent.get(event.id)) return false;
    this.#recent.set(event.id, true);
    return true;
  }
}
