/**
 * Sending one signed event to its targets and following the answers.
 * Contract: `docs/SITES.md`, 2.14 ("Targets", "Outcomes", "Status").
 *
 * - {@link targetsOf}: the home relays unless the viewer set `home` to
 *   false, and the viewer write relays.
 * - {@link Publication}: one outcome per target, `sending` until the relay
 *   answers; `timeout` after 10 seconds, replaced by an answer that arrives
 *   later; `unreachable` when the connection could not be opened or closed
 *   before the answer. `onChange` is called on every change (the element
 *   dispatches `ss-relay`), `onSettled` once, when no target is `sending`
 *   any more and at the latest 10 seconds after sending (`ss-publish`).
 * - {@link publishStatus}: the status of the event as a whole.
 *
 * @module
 */
import type { Event } from "@nostr/tools/core";
import { type OkAnswer, poolRelay } from "./pool.ts";

/** The outcome at one target (2.14). */
export type Outcome =
  | "sending"
  | "accepted"
  | "pending"
  | "refused"
  | "timeout"
  | "unreachable";

/** The outcome at one target, as kept in the outbox and sent with `ss-relay`. */
export interface TargetOutcome {
  url: string;
  home: boolean;
  outcome: Outcome;
  /** The relay's message, if any. */
  message: string;
}

/** The status of an event as a whole (2.14); `rejected` only in the outbox. */
export type PublishStatus =
  | "published"
  | "pending"
  | "elsewhere"
  | "failed"
  | "rejected";

/** How long an `OK` is waited for before the outcome is `timeout`. */
export const OK_TIMEOUT_MS = 10_000;

/** The targets of a publication (2.14), home relays first, without duplicates. */
export function targetsOf(
  home: readonly string[],
  homeEnabled: boolean,
  viewerWrite: readonly string[],
): { url: string; home: boolean }[] {
  const out: { url: string; home: boolean }[] = [];
  if (homeEnabled) {
    for (const url of home) {
      if (!out.some((t) => t.url === url)) out.push({ url, home: true });
    }
  }
  for (const url of viewerWrite) {
    if (!out.some((t) => t.url === url)) out.push({ url, home: false });
  }
  return out;
}

/**
 * The outcome an `OK` answer gives (2.14): `pending` for a message starting
 * with `pending:`, and also for the `duplicate:` answer a node gives to an
 * event it already holds for moderation (2.11, `duplicate: already held for
 * moderation`); a sent-again comment that is held stays `pending`.
 */
export function outcomeOf(answer: OkAnswer): Outcome {
  if (!answer.ok) return "refused";
  const message = answer.message;
  if (message.startsWith("pending:")) return "pending";
  if (/^duplicate:.*\b(held|pending)\b/i.test(message)) return "pending";
  return "accepted";
}

/** The status of the event as a whole: the first that applies (2.14). */
export function publishStatus(
  outcomes: readonly Pick<TargetOutcome, "home" | "outcome">[],
): Exclude<PublishStatus, "rejected"> {
  if (outcomes.some((o) => o.home && o.outcome === "accepted")) {
    return "published";
  }
  if (outcomes.some((o) => o.home && o.outcome === "pending")) return "pending";
  if (outcomes.some((o) => !o.home && o.outcome === "accepted")) {
    return "elsewhere";
  }
  return "failed";
}

/** Sends with a relay of the pool; replaceable in tests. */
export type Sender = (
  url: string,
  event: Event,
  onAnswer: (answer: OkAnswer) => void,
  onUnreachable: () => void,
) => () => void;

const poolSender: Sender = (url, event, onAnswer, onUnreachable) =>
  poolRelay(url).publish(event, onAnswer, onUnreachable);

/** One signed event on its way to its targets. */
export class Publication {
  readonly outcomes: TargetOutcome[];
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #stops = new Map<string, () => void>();
  #settled = false;
  #settleTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly event: Event,
    targets: readonly { url: string; home: boolean }[],
    readonly onChange: (outcome: TargetOutcome) => void,
    readonly onSettled: (publication: Publication) => void,
    readonly send: Sender = poolSender,
    readonly timeoutMs = OK_TIMEOUT_MS,
  ) {
    this.outcomes = targets.map((t) => ({
      url: t.url,
      home: t.home,
      outcome: "sending",
      message: "",
    }));
  }

  /** The status as a whole now. */
  get status(): Exclude<PublishStatus, "rejected"> {
    return publishStatus(this.outcomes);
  }

  /** Whether `onSettled` was called. */
  get settled(): boolean {
    return this.#settled;
  }

  /** Send to every target. */
  start(): void {
    for (const target of this.outcomes) this.onChange({ ...target });
    for (const target of this.outcomes) this.#sendTo(target);
    this.#settleTimer = setTimeout(() => this.#settle(), this.timeoutMs);
    this.#checkSettled();
  }

  /**
   * Send again to the targets whose outcome is `timeout` or `unreachable`
   * (the `retry` part). `onSettled` is called once more when they are done.
   */
  retry(): boolean {
    const again = this.outcomes.filter((o) =>
      o.outcome === "timeout" || o.outcome === "unreachable"
    );
    if (again.length === 0) return false;
    this.#settled = false;
    for (const target of again) this.#sendTo(target);
    clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => this.#settle(), this.timeoutMs);
    return true;
  }

  /** Stop waiting for answers. */
  stop(): void {
    clearTimeout(this.#settleTimer);
    for (const timer of this.#timers.values()) clearTimeout(timer);
    for (const stop of this.#stops.values()) stop();
    this.#timers.clear();
    this.#stops.clear();
  }

  #set(target: TargetOutcome, outcome: Outcome, message = ""): void {
    if (target.outcome === outcome && target.message === message) return;
    target.outcome = outcome;
    target.message = message;
    this.onChange({ ...target });
    this.#checkSettled();
  }

  #sendTo(target: TargetOutcome): void {
    this.#stops.get(target.url)?.();
    clearTimeout(this.#timers.get(target.url));
    if (target.outcome !== "sending") this.#set(target, "sending");
    this.#timers.set(
      target.url,
      setTimeout(() => {
        if (target.outcome === "sending") this.#set(target, "timeout");
      }, this.timeoutMs),
    );
    const stop = this.send(
      target.url,
      this.event,
      (answer) => {
        clearTimeout(this.#timers.get(target.url));
        // An answer replaces `sending` and a `timeout`; it is final.
        this.#set(target, outcomeOf(answer), answer.message);
      },
      () => {
        clearTimeout(this.#timers.get(target.url));
        if (target.outcome === "sending" || target.outcome === "timeout") {
          this.#set(target, "unreachable");
        }
      },
    );
    this.#stops.set(target.url, stop);
  }

  #checkSettled(): void {
    if (this.#settled) return;
    if (this.outcomes.some((o) => o.outcome === "sending")) return;
    this.#settle();
  }

  #settle(): void {
    if (this.#settled) return;
    this.#settled = true;
    clearTimeout(this.#settleTimer);
    this.onSettled(this);
  }
}
