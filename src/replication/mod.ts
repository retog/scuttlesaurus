/**
 * Proactive, social-distance based replication over outgoing relay
 * connections (NIP-01), choosing relays by the outbox model (NIP-65).
 * Contract: `docs/ARCHITECTURE.md`.
 * @module
 */
import type {
  Config,
  EventStore,
  Replicator,
  ReplicatorLinks,
  SocialGraph,
} from "../types.ts";
import type { ReplicatorOptions } from "./options.ts";
import { NodeReplicator } from "./replicator.ts";

export type { ReplicatorOptions } from "./options.ts";
export { planRelays, replicatedAuthors } from "./plan.ts";
export type { PlanInput, PlannedRelay } from "./plan.ts";

/**
 * Create the replicator. Nothing connects until `start()`; `start()` does
 * nothing while `config.replication.enabled` is false or the node has no
 * owner. The configuration is read when a plan is made, so changes take effect
 * on the next `stop()`/`start()`.
 *
 * @param events Where received events go, and where relay lists come from.
 * @param graph Whose events to replicate, and at what distance.
 * @param config The live configuration.
 * @param options Tuning for tests; `main.ts` passes none.
 * @param links The community, whose members are replicated as authors at
 *   distance 1 and whose moderators' follow sets are fetched too, and the
 *   admission gate every new event from a relay passes before it is stored
 *   (`docs/SITES.md`, 2.10 and 2.11). The plan is made again when the roles
 *   change.
 */
export function createReplicator(
  events: EventStore,
  graph: SocialGraph,
  config: Config,
  options?: ReplicatorOptions,
  links?: ReplicatorLinks,
): Replicator {
  return new NodeReplicator(events, graph, config, options, links);
}
