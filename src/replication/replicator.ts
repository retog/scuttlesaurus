/**
 * The replicator: pulls the events of everybody in the social graph from the
 * relays they publish to (NIP-65 outbox model) and pushes local events out.
 * @module
 */
import type {
  AuthorPlan,
  Config,
  EventStore,
  Filter,
  NostrEvent,
  PublishResult,
  ReplicationStatus,
  Replicator,
  ReplicatorLinks,
  SocialGraph,
} from "../types.ts";
import { type ReplicatorOptions, resolveOptions } from "./options.ts";
import {
  type PublishContext,
  publishEvent,
  publishToRelays,
} from "./publish.ts";
import { lookupEvents } from "./lookup.ts";
import { effectiveAuthors, Run } from "./run.ts";

/** The implementation behind {@link createReplicator}. */
export class NodeReplicator implements Replicator {
  readonly #events: EventStore;
  readonly #graph: SocialGraph;
  readonly #config: Config;
  readonly #options: ReturnType<typeof resolveOptions>;
  readonly #links: ReplicatorLinks;
  #run: Run | undefined;
  /** The shutdown of the previous run; the next run starts after it. */
  #closing: Promise<void> = Promise.resolve();

  constructor(
    events: EventStore,
    graph: SocialGraph,
    config: Config,
    options?: ReplicatorOptions,
    links: ReplicatorLinks = {},
  ) {
    this.#events = events;
    this.#graph = graph;
    this.#config = config;
    this.#options = resolveOptions(options);
    this.#links = links;
  }

  start(): void {
    if (this.#run) return;
    if (!this.#config.replication.enabled || !this.#config.owner) return;
    this.#run = new Run({
      events: this.#events,
      graph: this.#graph,
      config: this.#config,
      options: this.#options,
      links: this.#links,
    });
    this.#run.begin(this.#closing);
  }

  stop(): Promise<void> {
    const run = this.#run;
    if (run) {
      this.#run = undefined;
      this.#closing = run.close().catch((error) => {
        console.error("replication: shutdown failed:", error);
      });
    }
    return this.#closing;
  }

  status(): ReplicationStatus {
    const authorsByHop: number[] = [];
    for (
      const distance of effectiveAuthors(this.#graph, this.#config).values()
    ) {
      authorsByHop[distance] = (authorsByHop[distance] ?? 0) + 1;
    }
    for (let i = 0; i < authorsByHop.length; i++) authorsByHop[i] ??= 0;
    return {
      enabled: this.#config.replication.enabled,
      running: this.#run !== undefined,
      authorsByHop,
      relays: this.#run?.relayStatuses() ?? [],
      ...(this.#run ? { inbox: { ...this.#run.inboxCounts() } } : {}),
      ...(this.#run?.planSummary() ? { plan: this.#run.planSummary() } : {}),
    };
  }

  explainAuthor(pubkey: string): AuthorPlan | undefined {
    return this.#run?.explainAuthor(pubkey);
  }

  publish(event: NostrEvent): Promise<PublishResult[]> {
    return publishEvent(this.#publishContext(), event);
  }

  publishTo(event: NostrEvent, relays: string[]): Promise<PublishResult[]> {
    return publishToRelays(this.#publishContext(), event, relays);
  }

  lookup(filters: Filter[]): Promise<NostrEvent[]> {
    return lookupEvents(this.#publishContext(), filters);
  }

  #publishContext(): PublishContext {
    return {
      events: this.#events,
      config: this.#config,
      options: this.#options,
      openConnection: (url) => this.#run?.openConnection(url),
    };
  }
}
