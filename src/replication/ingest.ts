/**
 * The way events enter the store: an event whose id is already known is never
 * verified again (NIP-01); the store only records the relay it came from as one
 * more `nostr:seenOn`, after checking that it is the event it claims to be.
 * Every other event is verified exactly once, checked by the blob filter
 * (`src/spam/`), offered to the admission gate of hosted discussions
 * (`docs/SITES.md`, 2.11) and stored with the relay it came from as
 * provenance.
 * @module
 */
import { validateEvent, verifyEvent } from "@nostr/tools/pure";
import type {
  BlobFilter,
  EventStore,
  IngestGate,
  NostrEvent,
} from "../types.ts";
import { describe } from "./connection.ts";
import type { InboxVerdict } from "./inbox_gate.ts";

/**
 * A check for one call of {@link Ingest.handle}, asked about a new event after
 * its signature is verified (the inbox gate). `defer` and `refuse` both keep
 * the event out; `defer` is reported as `deferred` so the caller can ask again.
 */
export type IngestCheck = (event: NostrEvent) => Promise<InboxVerdict>;

/**
 * Read an `EVENT` payload from a relay. Only the structure is checked here
 * (NIP-01 field types); the signature is {@link Ingest}'s business.
 */
export function parseEvent(raw: unknown): NostrEvent | undefined {
  if (!validateEvent(raw)) return undefined;
  const { id, sig } = raw as { id?: unknown; sig?: unknown };
  return typeof id === "string" && typeof sig === "string"
    ? raw as NostrEvent
    : undefined;
}

/**
 * What became of an event offered to {@link Ingest.handle}. `error` means the
 * store failed, as opposed to `invalid` and `rejected`, which are verdicts on
 * the event: offering it again later may succeed, so the caller must not treat
 * it as fetched. An event the gate held for moderation or dropped, and one the
 * blob filter refused, is `rejected`.
 */
export type IngestOutcome =
  | "stored"
  | "known"
  | "invalid"
  | "rejected"
  | "deferred"
  | "error";

/** Verifies and stores events received from relays. */
export class Ingest {
  readonly #events: EventStore;
  readonly #gate: IngestGate | undefined;
  readonly #blobs: BlobFilter | undefined;
  readonly #inFlight = new Map<string, Promise<IngestOutcome>>();
  readonly #running = new Set<Promise<unknown>>();

  /**
   * @param gate Asked about every new, verified event before it is stored
   *   (`docs/SITES.md`, 2.11); events it holds or drops count as `rejected`.
   * @param blobs Refuses opaque blob notes (`src/spam/`) before the gate is
   *   asked; refused events count as `rejected`.
   */
  constructor(events: EventStore, gate?: IngestGate, blobs?: BlobFilter) {
    this.#events = events;
    this.#gate = gate;
    this.#blobs = blobs;
  }

  /**
   * Store an event received from `relay` unless it is already known, in which
   * case only the relay is recorded (`known`). Never rejects.
   */
  handle(
    relay: string,
    event: NostrEvent,
    check?: IngestCheck,
  ): Promise<IngestOutcome> {
    if (this.#events.has(event.id)) return this.#again(relay, event);
    // The same event often arrives from two relays at once; the in-flight map
    // makes sure only the first is verified. The other one is recorded as a
    // further relay once the first is stored.
    const first = this.#inFlight.get(event.id);
    if (first) {
      // Recorded as a further relay once the first is stored. When the first
      // did not store it (the event was invalid, a check kept it out, the
      // store failed), this caller goes its own way, with its own check: the
      // first caller's verdict is not this caller's, and "known" would make
      // it treat as fetched an event the store does not have.
      // An invalid event is invalid for everybody and is not verified again.
      return first.then((outcome) =>
        this.#events.has(event.id)
          ? this.#again(relay, event)
          : outcome === "invalid"
          ? "invalid"
          : this.handle(relay, event, check)
      );
    }
    const work = this.#store(relay, event, check).finally(() => {
      this.#inFlight.delete(event.id);
      this.#running.delete(work);
    });
    this.#inFlight.set(event.id, work);
    this.#running.add(work);
    return work;
  }

  /** An event already in the store, offered by another (or the same) relay. */
  #again(relay: string, event: NostrEvent): Promise<IngestOutcome> {
    const work = this.#events.add(event, { seenOn: relay, verified: true })
      .then((result): IngestOutcome =>
        // Not the event it claims to be: its id does not match its fields.
        result.status === "rejected" ? "invalid" : "known"
      )
      .catch((error): IngestOutcome => {
        console.error(
          `replication: could not record a relay:`,
          describe(error),
        );
        return "rejected";
      })
      .finally(() => this.#running.delete(work));
    this.#running.add(work);
    return work;
  }

  /** Resolves when no event is being verified or stored. */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
  }

  async #store(
    relay: string,
    event: NostrEvent,
    check: IngestCheck | undefined,
  ): Promise<IngestOutcome> {
    try {
      if (!verifyEvent(event)) return "invalid";
      if (this.#blobs?.refuses(event)) return "rejected";
      if (check) {
        const verdict = await check(event);
        if (verdict === "defer") return "deferred";
        if (verdict === "refuse") return "rejected";
      }
      if (this.#gate && await this.#gate(event, relay) !== "store") {
        return "rejected";
      }
      const result = await this.#events.add(event, {
        seenOn: relay,
        verified: true,
      });
      return result.status === "stored"
        ? "stored"
        : result.status === "rejected"
        ? "rejected"
        : "known";
    } catch (error) {
      console.error(`replication: could not store an event:`, describe(error));
      return "error";
    }
  }
}
