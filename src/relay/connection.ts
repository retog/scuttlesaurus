/**
 * One client WebSocket. Reads frames and answers `EVENT` (NIP-01 publishing,
 * with the policy of graph authors and members and the admission of comments
 * of `docs/SITES.md`, 2.11), `REQ` and `CLOSE` (NIP-01 subscriptions),
 * `COUNT` (NIP-45) and `AUTH` (NIP-42). Gift wraps (NIP-59) go to the
 * mailbox and are read by their recipients only, once authenticated
 * (`docs/MESSAGES.md`). Live events reach it through
 * {@link ClientConnection.deliver} and {@link ClientConnection.deliverPrivate}.
 * @module
 */
import { matchFilters } from "@nostr/tools/filter";
import { bytesToHex } from "@nostr/tools/utils";
import type { Filter } from "@nostr/tools/filter";
import type {
  AddResult,
  Config,
  NostrEvent,
  Submission,
  SubmissionSource,
} from "../types.ts";
import type { RelayServerOptions } from "./mod.ts";
import { ClientLimits, MAX_WATCHED_PER_CLIENT } from "./client_limits.ts";
import type { ReplayBuffer } from "./replay_buffer.ts";
import { GIFT_WRAP_KIND, recipientOf } from "../messages/mod.ts";
import { meetsPow } from "../discussions/comment.ts";
import {
  authProblem,
  clampLimit,
  errorMessage,
  eventIdOf,
  isSubscriptionId,
  MAX_BUFFERED_BYTES,
  MAX_SUBSCRIPTIONS,
  NOSTR_CONNECT_KIND,
  nostrConnectProblem,
  parseFilters,
  parseFrame,
  parseSignedEvent,
  withMachinePrefix,
} from "./protocol.ts";

/** A REQ subscription on one connection. */
interface Subscription {
  /** The filters for the event store: without the gift wrap kind. */
  readonly filters: Filter[];
  /**
   * The filters for the mailbox: those that asked for kind 1059, narrowed to
   * it. Their `#p` are pubkeys this connection authenticated as.
   */
  readonly privateFilters: Filter[];
  /**
   * Live events that arrived while the stored query was running. Undefined
   * once the stored events have been sent and the subscription is live.
   */
  buffer: NostrEvent[] | undefined;
}

/**
 * The state and protocol handling of one client connection. Created by the
 * relay for each upgraded WebSocket; reports itself gone through `onGone`.
 */
export class ClientConnection {
  readonly #socket: WebSocket;
  readonly #options: RelayServerOptions;
  readonly #onGone: (connection: ClientConnection) => void;
  readonly #replay: ReplayBuffer;
  readonly #subscriptions = new Map<string, Subscription>();
  /** Ends this connection's interest in Nostr Connect recipients. */
  readonly #unwatch: (() => void)[] = [];
  /** Pubkeys this connection has declared interest in. */
  readonly #watching = new Set<string>();
  /** The allowance this connection shares with its client address. */
  readonly #limits: ClientLimits;
  /** Where the client is and which origin it reached the node at. */
  readonly #source: SubmissionSource;
  /** The NIP-42 challenge, once one was sent. */
  #challenge: string | undefined;
  /** The pubkeys this connection authenticated as (NIP-42). */
  readonly #authenticated = new Set<string>();
  /** Whether this connection counts in its address's `members`. */
  #countedAsMember = false;
  #closed = false;

  /**
   * @param socket The upgraded server-side WebSocket.
   * @param options The relay options, read at the time of each use.
   * @param onGone Called once when the connection has ended.
   * @param replay The relay's buffer of recent Nostr Connect events.
   * @param limits The allowance of the client address this connection is from.
   * @param source The client address and the origin of the WebSocket request,
   *   for the admission of comments (`docs/SITES.md`, 2.11).
   */
  constructor(
    socket: WebSocket,
    options: RelayServerOptions,
    onGone: (connection: ClientConnection) => void,
    replay: ReplayBuffer,
    limits: ClientLimits = new ClientLimits(),
    source: SubmissionSource = {},
  ) {
    this.#socket = socket;
    this.#options = options;
    this.#onGone = onGone;
    this.#replay = replay;
    this.#limits = limits;
    this.#source = source;
    socket.onmessage = (event) => this.#onFrame(event.data);
    socket.onclose = () => this.#finish();
    socket.onerror = () => this.#finish();
  }

  /** Whether the connection has ended. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Offers an accepted event to every subscription of this connection that
   * matches it. Subscriptions still loading their stored events buffer it.
   */
  deliver(event: NostrEvent): void {
    if (this.#closed) return;
    for (const [id, subscription] of this.#subscriptions) {
      if (!matchFilters(subscription.filters, event)) continue;
      this.#push(id, subscription, event);
    }
  }

  /**
   * Offers a gift wrap the mailbox just took to the subscriptions that asked
   * for it: only those whose mailbox filters match, which name pubkeys this
   * connection authenticated as.
   */
  deliverPrivate(wrap: NostrEvent): void {
    if (this.#closed) return;
    for (const [id, subscription] of this.#subscriptions) {
      if (subscription.privateFilters.length === 0) continue;
      if (!matchFilters(subscription.privateFilters, wrap)) continue;
      this.#push(id, subscription, wrap);
    }
  }

  #push(id: string, subscription: Subscription, event: NostrEvent): void {
    if (subscription.buffer) {
      subscription.buffer.push(event);
    } else {
      this.#send(["EVENT", id, event]);
    }
  }

  /** Ends the connection, forgetting its subscriptions, and closes the socket. */
  close(code = 1000, reason = ""): void {
    this.#finish();
    if (this.#socket.readyState === WebSocket.OPEN) {
      this.#socket.close(code, reason);
    }
  }

  #finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscriptions.clear();
    for (const release of this.#unwatch) release();
    this.#unwatch.length = 0;
    this.#limits.watched -= this.#watching.size;
    this.#watching.clear();
    if (this.#countedAsMember) {
      this.#countedAsMember = false;
      this.#limits.members = Math.max(0, this.#limits.members - 1);
    }
    this.#onGone(this);
  }

  #send(message: unknown[]): void {
    if (this.#closed || this.#socket.readyState !== WebSocket.OPEN) return;
    if (this.#socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.close(1008, "slow consumer");
      return;
    }
    this.#socket.send(JSON.stringify(message));
  }

  #notice(message: string): void {
    this.#send(["NOTICE", message]);
  }

  #onFrame(data: unknown): void {
    if (this.#closed) return;
    const frame = parseFrame(data);
    if (!frame.ok) return this.#notice(frame.notice);
    const [type, ...args] = frame.parts;
    switch (type) {
      case "EVENT":
        void this.#publish(args[0]);
        return;
      case "REQ":
        this.#request(frame.parts);
        return;
      case "COUNT":
        void this.#count(frame.parts);
        return;
      case "CLOSE":
        this.#unsubscribe(frame.parts);
        return;
      case "AUTH":
        this.#authenticate(args[0]);
        return;
      default:
        this.#notice(`unknown message type ${JSON.stringify(type)}`);
    }
  }

  /** `EVENT` from a client: policy, then storage, then `OK` (NIP-01). */
  async #publish(candidate: unknown): Promise<void> {
    const id = eventIdOf(candidate);
    if (id === undefined) {
      return this.#notice(
        "EVENT needs an event object with a 64-character lowercase hex id",
      );
    }
    const parsed = parseSignedEvent(candidate);
    if ("error" in parsed) {
      return this.#send(["OK", id, false, withMachinePrefix(parsed.error)]);
    }
    const { event } = parsed;
    const { config, events, graph, community, discussions } = this.#options;
    if (event.kind === GIFT_WRAP_KIND && config.messages.enabled) {
      return await this.#publishGiftWrap(event);
    }
    const inGraph = (pubkey: string) =>
      graph.distance(pubkey) !== undefined || community.isMember(pubkey);
    // NIP-46: a signer's key and a client's throwaway key are outside the
    // owner's graph, so a well-formed Nostr Connect event is let through for
    // any author, even before the node has an owner (first-run setup with a
    // signer app). It is ephemeral: relayed, never stored. Anything else, and
    // a malformed 24133 from a member, takes the normal policy below.
    const connectProblem = config.nostrConnect
      ? nostrConnectProblem(event)
      : "disabled";
    if (
      connectProblem === undefined &&
      !inGraph(event.pubkey) &&
      !this.#limits.takeConnectToken()
    ) {
      return this.#send([
        "OK",
        id,
        false,
        "rate-limited: too many Nostr Connect events, slow down",
      ]);
    }
    if (connectProblem !== undefined) {
      if (config.owner === undefined) {
        return this.#send([
          "OK",
          id,
          false,
          "blocked: this relay has no owner yet",
        ]);
      }
      // Opaque blob notes (src/spam/) are refused from anybody but the
      // owner, before a hosted discussion could hold one for moderation.
      if (this.#options.blobFilter?.refuses(event)) {
        return this.#send([
          "OK",
          id,
          false,
          "blocked: the content is an opaque blob, which this relay does not take",
        ]);
      }
      // Comments of hosted discussions: admitted, held or refused (2.11).
      const decision = discussions
        ? await this.#submit(event)
        : { verdict: "pass" as const };
      if (decision === undefined) return;
      if (decision.verdict === "held") {
        // Kept apart from the graph: not stored, not sent to subscriptions,
        // not forwarded.
        return this.#send(["OK", id, true, decision.message]);
      }
      if (decision.verdict === "refuse") {
        return this.#send(["OK", id, false, decision.message]);
      }
      // An event this node already stores (such as a comment a moderator
      // admitted) is a duplicate for whoever re-sends it, not a refusal
      // (NIP-01; `docs/SITES.md`, 2.11 and 2.14).
      if (
        decision.verdict === "pass" && !inGraph(event.pubkey) &&
        !events.has(event.id)
      ) {
        const reason = event.kind === NOSTR_CONNECT_KIND && config.nostrConnect
          ? `invalid: ${connectProblem}`
          : `blocked: author is not within ${config.replication.hops} hops of this relay's owner`;
        return this.#send(["OK", id, false, reason]);
      }
    }

    // The answer goes out as soon as the outcome is settled and the event is
    // durable. With qlever-dir that can be long before queries see it, while
    // the index is rebuilt; waiting for that would outlast clients' timeouts
    // for events the node does accept.
    let answered = false;
    const answer = (result: AddResult) => {
      if (answered) return;
      answered = true;
      this.#answer(event, result);
    };
    try {
      answer(
        await events.add(event, {
          verified: true,
          priority: true,
          onDurable: answer,
        }),
      );
    } catch (error) {
      if (!answered) {
        answered = true;
        this.#send(["OK", id, false, `error: ${errorMessage(error)}`]);
      }
    }
  }

  /**
   * The admission decision on an event (`docs/SITES.md`, 2.11). Undefined
   * when it failed; the client has been answered then.
   */
  async #submit(
    event: NostrEvent,
  ): Promise<Submission | undefined> {
    try {
      return await this.#options.discussions!.submit(event, this.#source);
    } catch (error) {
      this.#send(["OK", event.id, false, `error: ${errorMessage(error)}`]);
      return undefined;
    }
  }

  /**
   * Sends the NIP-42 challenge of this connection, once; the same challenge
   * stands for the rest of the connection.
   */
  #challengeClient(): void {
    if (this.#challenge !== undefined) return;
    this.#challenge = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    this.#send(["AUTH", this.#challenge]);
  }

  /** `AUTH` from a client (NIP-42): answered with `OK`. */
  #authenticate(candidate: unknown): void {
    const id = eventIdOf(candidate);
    if (id === undefined) {
      return this.#notice(
        "AUTH needs an event object with a 64-character lowercase hex id",
      );
    }
    const parsed = parseSignedEvent(candidate);
    if ("error" in parsed) {
      return this.#send(["OK", id, false, withMachinePrefix(parsed.error)]);
    }
    const host = authHost(
      this.#options.config,
      this.#source.origin,
      this.#source.client,
    );
    if (host === undefined) {
      return this.#send([
        "OK",
        id,
        false,
        "restricted: this relay does not know its own address (PUBLIC_URL is not set), so it cannot check the relay tag",
      ]);
    }
    const problem = authProblem(
      parsed.event,
      this.#challenge,
      host,
      Date.now() / 1000,
    );
    if (problem !== undefined) {
      return this.#send(["OK", id, false, `invalid: ${problem}`]);
    }
    this.#authenticated.add(parsed.event.pubkey);
    if (!this.#countedAsMember && this.#authenticatedMember()) {
      this.#countedAsMember = true;
      this.#limits.members++;
    }
    this.#send(["OK", id, true, ""]);
  }

  /** Whether this connection authenticated as a member of the community. */
  #authenticatedMember(): boolean {
    return this.#memberPubkey() !== undefined;
  }

  /** The first pubkey this connection authenticated as that is a member. */
  #memberPubkey(): string | undefined {
    return [...this.#authenticated].find((pubkey) =>
      this.#options.community.isMember(pubkey)
    );
  }

  /**
   * `EVENT` of a gift wrap (NIP-59; `docs/MESSAGES.md`, "Receiving" and
   * "Sending to other relays"). For a recipient with a mailbox here (the
   * owner and the members) it is kept, from anybody, within the limits for
   * connections that are not authenticated as a member. For anybody else it
   * is sent on to the recipient's relays, when the connection authenticated
   * as a member.
   */
  async #publishGiftWrap(wrap: NostrEvent): Promise<void> {
    const { config, community, mailbox, deliver } = this.#options;
    const { id } = wrap;
    if (config.owner === undefined || !mailbox) {
      return this.#send([
        "OK",
        id,
        false,
        "blocked: this relay has no owner yet",
      ]);
    }
    const recipient = recipientOf(wrap);
    if (!recipient) {
      return this.#send([
        "OK",
        id,
        false,
        "invalid: a gift wrap needs exactly one p tag with the recipient's pubkey",
      ]);
    }
    const member = this.#authenticatedMember();
    if (community.isMember(recipient)) {
      if (!member) {
        const bits = config.messages.powBits;
        if (!meetsPow(wrap, bits)) {
          // A member may authenticate instead (members need no proof of
          // work), so the challenge goes with the refusal.
          this.#challengeClient();
          return this.#send([
            "OK",
            id,
            false,
            `pow: this node needs a proof of work of ${bits} bits on gift wraps (NIP-13)`,
          ]);
        }
        if (!this.#limits.takeMessageToken()) {
          this.#challengeClient();
          return this.#send([
            "OK",
            id,
            false,
            "rate-limited: too many private messages from your address, slow down",
          ]);
        }
      }
      try {
        const result = await mailbox.deposit(wrap, { stranger: !member });
        switch (result.status) {
          case "stored":
            return this.#send(["OK", id, true, ""]);
          case "duplicate":
            return this.#send([
              "OK",
              id,
              true,
              "duplicate: already have this event",
            ]);
          case "refused":
            return this.#send(["OK", id, false, result.reason]);
        }
      } catch (error) {
        return this.#send(["OK", id, false, `error: ${errorMessage(error)}`]);
      }
    }
    if (!member) {
      this.#challengeClient();
      return this.#send([
        "OK",
        id,
        false,
        "auth-required: this node keeps private messages for its members only; authenticate as a member to send them elsewhere",
      ]);
    }
    if (!deliver) {
      return this.#send([
        "OK",
        id,
        false,
        "blocked: this node does not send private messages to other relays",
      ]);
    }
    try {
      const outcome = await deliver(wrap, recipient, this.#memberPubkey()!);
      this.#send([
        "OK",
        id,
        outcome.ok,
        outcome.ok ? "" : withMachinePrefix(outcome.message),
      ]);
    } catch (error) {
      this.#send(["OK", id, false, `error: ${errorMessage(error)}`]);
    }
  }

  /**
   * Splits filters into those for the event store and those for the mailbox
   * (the ones that ask for kind 1059, narrowed to it). The reason, with its
   * machine prefix, when the mailbox filters ask for anything but the
   * mailboxes of pubkeys this connection authenticated as.
   */
  #split(
    filters: Filter[],
  ): Split | { refusal: string } {
    const { config, mailbox } = this.#options;
    const open: Filter[] = [];
    const privateFilters: Filter[] = [];
    const mixed: Split["mixed"] = [];
    for (const filter of filters) {
      const kinds = filter.kinds;
      if (!Array.isArray(kinds) || !kinds.includes(GIFT_WRAP_KIND)) {
        open.push(filter);
        continue;
      }
      const others = kinds.filter((kind) => kind !== GIFT_WRAP_KIND);
      const openPart = others.length > 0
        ? { ...filter, kinds: others }
        : undefined;
      if (openPart) open.push(openPart);
      if (!config.messages.enabled || !mailbox) continue;
      const recipients = filter["#p"];
      if (
        !Array.isArray(recipients) || recipients.length === 0 ||
        !recipients.every((p) =>
          typeof p === "string" && this.#authenticated.has(p)
        )
      ) {
        this.#challengeClient();
        return {
          refusal:
            "auth-required: gift wraps are served to their recipient only; authenticate and ask with #p",
        };
      }
      // The mailbox has no default limit of its own: the store's applies.
      const limit = Math.min(filter.limit ?? config.maxLimit, config.maxLimit);
      const privatePart = { ...filter, kinds: [GIFT_WRAP_KIND], limit };
      privateFilters.push(privatePart);
      if (openPart) mixed.push({ open: openPart, private: privatePart, limit });
    }
    return { filters: open, privateFilters, mixed };
  }

  /**
   * The stored events of a subscription, newest first. A filter that asked
   * for gift wraps and other kinds is answered from both, within its one
   * limit: its two parts are queried apart and cut together.
   */
  async #stored(split: Split): Promise<NostrEvent[]> {
    const { events, mailbox } = this.#options;
    const mixedOpen = new Set(split.mixed.map((m) => m.open));
    const mixedPrivate = new Set(split.mixed.map((m) => m.private));
    const plain = split.filters.filter((f) => !mixedOpen.has(f));
    const plainPrivate = split.privateFilters.filter((f) =>
      !mixedPrivate.has(f)
    );
    let stored = plain.length > 0 ? await events.query(plain) : [];
    if (mailbox && plainPrivate.length > 0) {
      stored = mergeNewest(stored, mailbox.query(plainPrivate));
    }
    for (const part of split.mixed) {
      const both = mergeNewest(
        await events.query([part.open]),
        mailbox ? mailbox.query([part.private]) : [],
      ).slice(0, part.limit);
      stored = mergeNewest(stored, both);
    }
    return dedupe(stored);
  }

  /** The `OK` for an event the store has settled, and what follows it. */
  #answer(event: NostrEvent, result: AddResult): void {
    const { id } = event;
    const { config } = this.#options;
    switch (result.status) {
      case "ephemeral":
        // A well-formed Nostr Connect event is also kept for a short while for
        // clients that were not subscribed at that moment (see ReplayBuffer).
        if (config.nostrConnect && nostrConnectProblem(event) === undefined) {
          this.#replay.add(event);
        }
        this.#send(["OK", id, true, ""]);
        this.#accepted(event);
        return;
      case "stored":
        this.#send(["OK", id, true, ""]);
        this.#accepted(event);
        return;
      case "duplicate":
        return this.#send([
          "OK",
          id,
          true,
          "duplicate: already have this event",
        ]);
      case "rejected":
        return this.#send([
          "OK",
          id,
          false,
          withMachinePrefix(result.reason || "rejected"),
        ]);
    }
  }

  #accepted(event: NostrEvent): void {
    try {
      this.#options.onAccepted?.(event);
    } catch (error) {
      console.error("relay: onAccepted failed:", errorMessage(error));
    }
  }

  /** `REQ`: registers the subscription, then sends stored events and EOSE. */
  #request(parts: unknown[]): void {
    const id = parts[1];
    if (!isSubscriptionId(id)) {
      return this.#notice(
        "REQ needs a subscription id of 1 to 64 characters",
      );
    }
    const parsed = parseFilters(parts.slice(2));
    if ("error" in parsed) {
      // An invalid REQ also ends any subscription it was meant to replace.
      this.#subscriptions.delete(id);
      return this.#send(["CLOSED", id, `invalid: ${parsed.error}`]);
    }
    if (
      !this.#subscriptions.has(id) &&
      this.#subscriptions.size >= MAX_SUBSCRIPTIONS
    ) {
      return this.#send([
        "CLOSED",
        id,
        "rate-limited: too many subscriptions",
      ]);
    }
    const maxLimit = this.#options.config.maxLimit;
    const split = this.#split(
      parsed.filters.map((filter) => clampLimit(filter, maxLimit)),
    );
    if ("refusal" in split) {
      this.#subscriptions.delete(id);
      return this.#send(["CLOSED", id, split.refusal]);
    }
    void this.#runSubscription(id, split);
  }

  /**
   * Live events are registered before the stored query starts, so none can
   * fall between the two. Events that arrive meanwhile are buffered, and those
   * the stored query already returned are not sent twice.
   */
  async #runSubscription(id: string, split: Split): Promise<void> {
    const { filters, privateFilters } = split;
    const subscription: Subscription = { filters, privateFilters, buffer: [] };
    this.#subscriptions.set(id, subscription);
    if (this.#options.config.nostrConnect) this.#watchRecipients(filters);

    let stored: NostrEvent[];
    try {
      stored = await this.#stored(split);
    } catch (error) {
      if (this.#subscriptions.get(id) === subscription) {
        this.#subscriptions.delete(id);
        this.#send(["CLOSED", id, `error: ${errorMessage(error)}`]);
      }
      return;
    }
    // Closed, or replaced by a newer REQ with the same id, while querying.
    if (this.#subscriptions.get(id) !== subscription) return;

    const sent = new Set<string>();
    for (const event of stored) {
      this.#send(["EVENT", id, event]);
      sent.add(event.id);
    }
    // Recent Nostr Connect events, as if stored. Empty when the toggle is off.
    if (this.#options.config.nostrConnect) {
      for (const event of this.#replay.match(filters)) {
        if (sent.has(event.id)) continue;
        this.#send(["EVENT", id, event]);
        sent.add(event.id);
      }
    }
    for (const event of subscription.buffer ?? []) {
      if (!sent.has(event.id)) this.#send(["EVENT", id, event]);
    }
    subscription.buffer = undefined;
    this.#send(["EOSE", id]);
  }

  /**
   * Tells the replay buffer which Nostr Connect recipients this connection
   * listens for, so that their messages are kept if the connection drops.
   * Interest lasts until the connection ends; the connections of one client
   * address can declare {@link MAX_WATCHED_PER_CLIENT} pubkeys between them.
   */
  #watchRecipients(filters: Filter[]): void {
    const fresh: string[] = [];
    for (const filter of filters) {
      const recipients = filter["#p"];
      if (!Array.isArray(recipients)) continue;
      if (filter.kinds && !filter.kinds.includes(NOSTR_CONNECT_KIND)) continue;
      for (const pubkey of recipients) {
        if (this.#limits.watched >= MAX_WATCHED_PER_CLIENT) break;
        if (typeof pubkey !== "string" || this.#watching.has(pubkey)) continue;
        this.#watching.add(pubkey);
        this.#limits.watched++;
        fresh.push(pubkey);
      }
    }
    if (fresh.length > 0) this.#unwatch.push(this.#replay.watch(fresh));
  }

  /** `COUNT` (NIP-45): the number of events the filters match. */
  async #count(parts: unknown[]): Promise<void> {
    const id = parts[1];
    if (!isSubscriptionId(id)) {
      return this.#notice(
        "COUNT needs a subscription id of 1 to 64 characters",
      );
    }
    const parsed = parseFilters(parts.slice(2));
    if ("error" in parsed) {
      return this.#send(["CLOSED", id, `invalid: ${parsed.error}`]);
    }
    const split = this.#split(parsed.filters);
    if ("refusal" in split) {
      return this.#send(["CLOSED", id, split.refusal]);
    }
    try {
      let count = split.filters.length > 0
        ? await this.#options.events.count(split.filters)
        : 0;
      if (split.privateFilters.length > 0 && this.#options.mailbox) {
        count += this.#options.mailbox.count(split.privateFilters);
      }
      this.#send(["COUNT", id, { count }]);
    } catch (error) {
      this.#send(["CLOSED", id, `error: ${errorMessage(error)}`]);
    }
  }

  /** `CLOSE`: forgets the subscription. Gets no reply (NIP-01). */
  #unsubscribe(parts: unknown[]): void {
    const id = parts[1];
    if (!isSubscriptionId(id)) {
      return this.#notice(
        "CLOSE needs a subscription id of 1 to 64 characters",
      );
    }
    this.#subscriptions.delete(id);
  }
}

/** Two lists of events, each newest first, as one list newest first. */
/** The filters of a subscription, split between the store and the mailbox. */
interface Split {
  /** For the event store. */
  filters: Filter[];
  /** For the mailbox: kind 1059, with a limit. */
  privateFilters: Filter[];
  /** The two parts of each filter that asked for both, and its limit. */
  mixed: { open: Filter; private: Filter; limit: number }[];
}

/** Events without repeats, in their order. */
function dedupe(events: NostrEvent[]): NostrEvent[] {
  const seen = new Set<string>();
  return events.filter((e) => !seen.has(e.id) && (seen.add(e.id), true));
}

function mergeNewest(a: NostrEvent[], b: NostrEvent[]): NostrEvent[] {
  if (b.length === 0) return a;
  if (a.length === 0) return b;
  return [...a, ...b].sort((x, y) =>
    y.created_at - x.created_at || (x.id < y.id ? -1 : 1)
  );
}

/** Host names of the loopback interface, accepted without a public URL. */
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;
/** Client keys (`clientKey`) of the loopback interface. */
const LOOPBACK_CLIENT = /^(127(\.\d{1,3}){3}|0:0:0:0::\/64)$/;

/**
 * The host name an authentication's `relay` tag must name (NIP-42): that of
 * the configured public URL. Without one, the host the client connected to is
 * trusted only on the loopback interface (development): elsewhere it comes
 * from the client's `Host` header, so a relay that passes a challenge on to
 * its own users could name itself and have their answers accepted here. The
 * host must be a loopback name and the client must connect from the
 * loopback interface itself (`client`, its address key), since the `Host`
 * header alone is the client's to choose.
 * `undefined` when no host can be trusted; authentication is then refused.
 */
export function authHost(
  config: Config,
  origin: string | undefined,
  client: string | undefined,
): string | undefined {
  try {
    if (config.publicUrl) return new URL(config.publicUrl).hostname;
    const host = origin ? new URL(origin).hostname : undefined;
    return host && LOOPBACK.test(host) && client &&
        LOOPBACK_CLIENT.test(client)
      ? host
      : undefined;
  } catch {
    return undefined;
  }
}
