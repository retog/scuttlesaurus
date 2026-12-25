/**
 * Which events the node forwards to their authors' relays after its relay
 * accepted them (`replication.forward`, `docs/ARCHITECTURE.md`,
 * "Publishing"), and that each is forwarded once.
 *
 * Ephemeral events (NIP-01, kinds 20000–29999, such as Nostr Connect
 * requests) are never forwarded: they are meant for whoever is connected to
 * this relay now. Since they are not stored, the store cannot tell a resent
 * copy from a new event either, so a client that resends one in a loop would
 * have every copy pushed to every relay of the author, and relays rate-limit
 * or ban the node for that. The ids forwarded recently are remembered for the
 * same reason: a client resending an event must not make the node send it
 * again.
 * @module
 */
import type { Config, NostrEvent } from "../types.ts";

/** How long a forwarded id is remembered. */
export const FORWARDED_MEMORY_MS = 10 * 60 * 1000;
/** Most ids remembered; the oldest are dropped first. */
export const FORWARDED_MEMORY_SIZE = 10_000;

/** Whether the kind is ephemeral (NIP-01): 20000–29999. */
function isEphemeral(kind: number): boolean {
  return kind >= 20000 && kind < 30000;
}

/** Decides, per accepted event, whether it is forwarded now. */
export class ForwardGate {
  readonly #now: () => number;
  /** Forwarded id to when; insertion order is time order. */
  readonly #recent = new Map<string, number>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * Whether `event` is to be forwarded under `policy` (`replication.forward`).
   * A `true` is remembered: the same id gets `false` for
   * {@link FORWARDED_MEMORY_MS}.
   */
  admit(
    event: NostrEvent,
    policy: Config["replication"]["forward"],
    owner: string | undefined,
  ): boolean {
    const wanted = policy === "all" ||
      (policy === "owner" && event.pubkey === owner);
    if (!wanted || isEphemeral(event.kind)) return false;
    const now = this.#now();
    this.#forget(now);
    if (this.#recent.has(event.id)) return false;
    this.#recent.set(event.id, now);
    if (this.#recent.size > FORWARDED_MEMORY_SIZE) {
      this.#recent.delete(this.#recent.keys().next().value!);
    }
    return true;
  }

  #forget(now: number): void {
    for (const [id, at] of this.#recent) {
      if (now - at < FORWARDED_MEMORY_MS) break;
      this.#recent.delete(id);
    }
  }
}
