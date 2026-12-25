/**
 * Starts a complete node: configuration, storage, social graph, community
 * roles, replication, relay, Blossom and the HTTP server, wired together. Used
 * by `main.ts` and by the tests. Contract: `docs/ARCHITECTURE.md`; roles:
 * `docs/SITES.md`, 2.10.
 * @module
 */
import { loadConfig } from "./config.ts";
import { openEventStore, openTripleStore } from "./store/mod.ts";
import { createSocialGraph } from "./social/mod.ts";
import { createCommunityRoles } from "./community/mod.ts";
import { openDiscussions } from "./discussions/mod.ts";
import { createDelivery, openMailbox } from "./messages/mod.ts";
import { createReplicator } from "./replication/mod.ts";
import { ForwardGate } from "./replication/forwarding.ts";
import { createRelayServer } from "./relay/mod.ts";
import { createBlossomServer } from "./blossom/mod.ts";
import { createHttpHandler } from "./http/mod.ts";
import { createBlobFilter } from "./spam/mod.ts";
import type {
  CommunityRoles,
  Config,
  ConfigManager,
  Discussions,
  EventStore,
  Mailbox,
  Node,
  NostrEvent,
  Replicator,
  SocialGraph,
} from "./types.ts";

/** A started node: its parts, the address it serves and how to stop it. */
export interface RunningNode {
  node: Node;
  /** The address to open locally, such as `http://127.0.0.1:7777`. */
  url: string;
  /** The port actually bound; differs from the configuration when it is 0. */
  port: number;
  /** Stops the node. Idempotent: later calls return the first call's result. */
  close(): Promise<void>;
}

/**
 * Start a node from the configuration in `env` (defaults to the process
 * environment; see {@link loadConfig}). Resolves once the HTTP server listens
 * and replication has started.
 *
 * @throws If the configuration is invalid or the port cannot be bound. Whatever
 *   was opened before the failure is closed again.
 */
export async function startNode(
  env?: Record<string, string | undefined>,
): Promise<RunningNode> {
  const configManager = await loadConfig(env);
  const config = configManager.config;
  const triples = await openTripleStore(config);
  let events: EventStore;
  try {
    events = await openEventStore(triples, config);
  } catch (error) {
    await triples.close();
    throw error;
  }

  let graph: SocialGraph | undefined;
  let community: CommunityRoles | undefined;
  let discussions: Discussions | undefined;
  let mailbox: Mailbox | undefined;
  let replicator: Replicator | undefined;
  let relay: Node["relay"] | undefined;
  let server: Deno.HttpServer | undefined;
  let reactions: { stop(): Promise<void> } | undefined;
  try {
    graph = createSocialGraph(events, config);
    // With the last result as a snapshot, the node serves at once and catches
    // up in the background; the full recomputation can take minutes on a node
    // with thousands of authors. Without one it is awaited, as before.
    if (await graph.restore?.()) {
      const restored = graph;
      restored.recompute().catch((error) => {
        console.error("social graph: recompute after restart failed:", error);
      });
    } else {
      await graph.recompute();
    }
    community = createCommunityRoles(events, config);
    await community.recompute();

    discussions = await openDiscussions({ events, graph, community, config });
    mailbox = await openMailbox(config.dataDir);

    const blobFilter = createBlobFilter(config);
    replicator = createReplicator(events, graph, config, undefined, {
      community,
      gate: discussions.gate,
      blobFilter,
    });
    const replicating = replicator;
    const forwarding = new ForwardGate();
    relay = createRelayServer({
      events,
      graph,
      config,
      community,
      discussions,
      onAccepted: (event) => forward(replicating, config, forwarding, event),
      mailbox,
      deliver: createDelivery(events, replicating, config),
      blobFilter,
    });
    const blossom = createBlossomServer({ triples, graph, config, community });
    const node: Node = {
      configManager,
      events,
      graph,
      community,
      discussions,
      mailbox,
      replicator,
      relay,
      blossom,
      blobFilter,
    };

    server = Deno.serve(
      { hostname: config.hostname, port: config.port, onListen() {} },
      createHttpHandler(node),
    );
    reactions = reactToChanges(configManager, graph, community, replicator);
    replicator.start();

    const parts = {
      server,
      reactions,
      replicator,
      relay,
      community,
      discussions,
      mailbox,
      graph,
      events,
    };
    const address = server.addr;
    if (address.transport !== "tcp") {
      throw new Error("the node must listen on a TCP port");
    }
    const port = address.port;
    let closing: Promise<void> | undefined;
    return {
      node,
      url: `http://${displayHost(config.hostname)}:${port}`,
      port,
      close: () => (closing ??= shutdown(parts)),
    };
  } catch (error) {
    await shutdown({
      server,
      reactions,
      replicator,
      relay,
      community,
      discussions,
      mailbox,
      graph,
      events,
    });
    throw error;
  }
}

/** The parts of a node that exist, in the order they are stopped. */
interface Parts {
  server?: Deno.HttpServer;
  reactions?: { stop(): Promise<void> };
  replicator?: Replicator;
  relay?: Node["relay"];
  community?: CommunityRoles;
  discussions?: Discussions;
  mailbox?: Mailbox;
  graph?: SocialGraph;
  events?: EventStore;
}

/**
 * Stops the parts that exist: no new requests first, then replication, the
 * relay, the community roles, the social graph and the store. Failures are logged and do not stop
 * the rest.
 */
async function shutdown(parts: Parts): Promise<void> {
  const steps: Array<[string, () => unknown]> = [
    ["http server", () => parts.server?.shutdown()],
    ["configuration listener", () => parts.reactions?.stop()],
    ["replicator", () => parts.replicator?.stop()],
    ["relay", () => parts.relay?.close()],
    ["community roles", () => parts.community?.close()],
    ["moderation store", () => parts.discussions?.close()],
    ["mailbox", () => parts.mailbox?.close()],
    ["social graph", () => parts.graph?.close()],
    ["event store", () => parts.events?.close()],
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      console.error(`shutdown: closing the ${name} failed`, error);
    }
  }
}

/**
 * Forwards an event the relay accepted to the author's write relays, as
 * `replication.forward` allows; never an ephemeral event, and each id once
 * ({@link ForwardGate}). Not awaited; failures are logged.
 */
export function forward(
  replicator: Replicator,
  config: Config,
  gate: ForwardGate,
  event: NostrEvent,
): void {
  if (!gate.admit(event, config.replication.forward, config.owner)) return;
  Promise.resolve()
    .then(() => replicator.publish(event))
    .then((results) => {
      // An event nobody took exists on this node only; say so.
      if (results.length > 0 && !results.some((result) => result.ok)) {
        const tried = results
          .map((result) => `${result.relay} (${result.message ?? "no answer"})`)
          .join(", ");
        console.warn(
          `replication: event ${event.id} was accepted by none of its author's relays: ${tried}`,
        );
      }
    })
    .catch((error) => console.error("replication: publish failed", error));
}

/**
 * Restarts replication whenever the configuration changes, after the social
 * graph and the community roles (owner, `community.id`) are recomputed. Reactions run one after another, so two quick changes
 * cannot interleave. `stop` stops listening and waits for a running reaction.
 */
function reactToChanges(
  configManager: ConfigManager,
  graph: SocialGraph,
  community: CommunityRoles,
  replicator: Replicator,
): { stop(): Promise<void> } {
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;
  const unsubscribe = configManager.onChange(() => {
    queue = queue.then(async () => {
      if (stopped) return;
      try {
        await graph.recompute();
        await community.recompute();
        await replicator.stop();
        replicator.start();
      } catch (error) {
        console.error(
          "replication restart after a configuration change failed",
          error,
        );
      }
    });
  });
  return {
    async stop() {
      stopped = true;
      unsubscribe();
      await queue;
    },
  };
}

/** The host to show in a URL: wildcard addresses become loopback. */
function displayHost(hostname: string): string {
  if (hostname === "0.0.0.0" || hostname === "") return "127.0.0.1";
  if (hostname === "::") return "[::1]";
  return hostname.includes(":") ? `[${hostname}]` : hostname;
}
