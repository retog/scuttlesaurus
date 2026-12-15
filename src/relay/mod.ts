/**
 * The NIP-01 relay served to clients. Contract: `docs/ARCHITECTURE.md`.
 *
 * Implements NIP-01 (EVENT, REQ, CLOSE and the OK, EOSE, CLOSED, NOTICE
 * replies), NIP-11 (relay information), NIP-45 (COUNT) and NIP-42 (AUTH),
 * which guards the mailboxes of private messages (`docs/MESSAGES.md`). Clients may publish events
 * from authors within the social graph of the owner and from members of the
 * community; comments of discussions the node hosts are decided by the
 * admission of `docs/SITES.md`, 2.11 (contract: `docs/SITES.md`, 2.10, 2.11).
 * @module
 */
import type {
  BlobFilter,
  CommunityRoles,
  Config,
  Discussions,
  EventStore,
  Mailbox,
  MessageDelivery,
  NostrEvent,
  RelayServer,
  SocialGraph,
} from "../types.ts";
import { externalBase } from "../base_url.ts";
import { ClientConnection } from "./connection.ts";
import { relayInformation } from "./nip11.ts";
import { clientAddress, noteLimitReached } from "../client_address.ts";
import { ClientLimitsTable } from "./client_limits.ts";
import { ReplayBuffer } from "./replay_buffer.ts";

export interface RelayServerOptions {
  events: EventStore;
  graph: SocialGraph;
  config: Config;
  /** Members are accepted as graph authors are (`docs/SITES.md`, 2.10). */
  community: CommunityRoles;
  /**
   * Admission of comments of hosted discussions (`docs/SITES.md`, 2.11).
   * Without it every event takes the policy of graph authors and members.
   */
  discussions?: Discussions;
  /**
   * Called for every event a client published and the relay stored (not for
   * comments held for moderation).
   */
  onAccepted?: (event: NostrEvent) => void;
  /**
   * The mailboxes of private messages (`docs/MESSAGES.md`). Without it gift
   * wraps are refused and never served.
   */
  mailbox?: Mailbox;
  /**
   * Sends gift wraps that an authenticated member addressed to somebody
   * without a mailbox here. Without it such gift wraps are refused.
   */
  deliver?: MessageDelivery;
  /**
   * Refuses opaque blob notes (`src/spam/`) with `blocked:`. Without it they
   * take the normal policy.
   */
  blobFilter?: BlobFilter;
}

/**
 * Creates the relay. It registers one listener on the event store, which fans
 * every accepted event out to the subscriptions of all connections (NIP-01).
 *
 * @param options The store, the social graph and the live configuration.
 * @returns The relay: WebSocket upgrades (NIP-01), NIP-11 information, and
 *   shutdown.
 */
export function createRelayServer(options: RelayServerOptions): RelayServer {
  const connections = new Set<ClientConnection>();
  let closed = false;
  const replay = new ReplayBuffer();
  const limits = new ClientLimitsTable();

  const unsubscribeStore = options.events.subscribe((event) => {
    for (const connection of [...connections]) connection.deliver(event);
  });
  const unsubscribeMailbox = options.mailbox?.subscribe((wrap) => {
    for (const connection of [...connections]) {
      connection.deliverPrivate(wrap);
    }
  });
  const unsubscribe = () => {
    unsubscribeStore();
    unsubscribeMailbox?.();
  };

  return {
    handleUpgrade(request: Request): Response {
      if (closed) {
        return new Response("the relay is shut down", { status: 503 });
      }
      const allowance = limits.admit(clientAddress(request));
      if (!allowance) {
        noteLimitReached(request);
        return new Response("too many connections from this address", {
          status: 429,
        });
      }
      // Read before the upgrade, which takes the request over.
      const source = {
        origin: originOf(request, options.config),
        client: clientAddress(request),
      };
      let upgrade: ReturnType<typeof Deno.upgradeWebSocket>;
      try {
        upgrade = Deno.upgradeWebSocket(request);
      } catch {
        limits.release(allowance);
        return new Response("expected a WebSocket upgrade", { status: 400 });
      }
      const connection = new ClientConnection(
        upgrade.socket,
        options,
        (gone) => {
          connections.delete(gone);
          limits.release(allowance);
        },
        replay,
        allowance,
        source,
      );
      connections.add(connection);
      return upgrade.response;
    },

    info(_request: Request): Response {
      return relayInformation(options.config);
    },

    connections(): number {
      return connections.size;
    },

    close(): void {
      if (closed) return;
      closed = true;
      unsubscribe();
      for (const connection of [...connections]) {
        connection.close(1001, "relay closed");
      }
      connections.clear();
    },
  };
}

/**
 * The origin the client opened the WebSocket at (`X-Forwarded-*` honoured
 * from a trusted proxy only, see `externalBase`), or the public URL's: the
 * own origin of `docs/SITES.md`, 2.1.
 */
function originOf(request: Request, config: Config): string | undefined {
  try {
    return new URL(externalBase(request, config)).origin;
  } catch {
    return undefined;
  }
}
