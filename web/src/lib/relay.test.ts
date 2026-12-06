/// <reference lib="deno.ns" />
/** The relay client switches identity cleanly (`docs/MESSAGES.md`, section 5). */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Event, EventTemplate } from "@nostr/tools/core";

/** A WebSocket the test drives: it opens and answers when told. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: unknown[][] = [];
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
  receive(message: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  types(): unknown[] {
    return this.sent.map((message) => message[0]);
  }
}

Object.defineProperty(globalThis, "WebSocket", {
  value: FakeSocket,
  configurable: true,
});
Object.defineProperty(globalThis, "location", {
  value: { protocol: "http:", host: "node.test" },
  configurable: true,
});

const relay = await import("./relay.ts");

function signerOf(pubkey: string) {
  let n = 0;
  return (template: EventTemplate): Promise<Event> =>
    Promise.resolve({
      ...template,
      pubkey,
      id: `${pubkey.slice(0, 8)}${String(++n).padStart(56, "0")}`,
      sig: "",
    } as Event);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const alice = "a".repeat(64);
const bob = "b".repeat(64);

Deno.test({
  name:
    "relay client: a change of identity ends the previous identity's authenticated work",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const signAlice = signerOf(alice);
    const closed: string[] = [];
    relay.subscribe([{ kinds: [1059], "#p": [alice] }], () => {}, {
      auth: signAlice,
      onClosed: (reason) => closed.push(reason),
    });
    const publicEvents: Event[] = [];
    relay.subscribe([{ kinds: [1] }], (event) => publicEvents.push(event));
    const first = FakeSocket.all.at(-1)!;
    first.open();
    const inbox = first.sent.find((m) => m[0] === "REQ")![1] as string;

    // Alice authenticates when the relay asks.
    first.receive(["AUTH", "challenge-1"]);
    first.receive(["CLOSED", inbox, "auth-required: the mailbox"]);
    await tick();
    const auth = first.sent.find((m) => m[0] === "AUTH")![1] as Event;
    assertEquals(auth.pubkey, alice);
    first.receive(["OK", auth.id, true, ""]);
    await tick();

    // A gift wrap of Alice's is under way when Bob signs in.
    const wrap = { id: "f".repeat(64), kind: 1059 } as Event;
    const sending = relay.publishAuthenticated(wrap, signAlice);
    await tick();
    assert(first.sent.some((m) => m[0] === "EVENT"));
    relay.useIdentity(bob);
    await assertRejects(() => sending, relay.IdentityChangedError);
    assertEquals(first.readyState, FakeSocket.CLOSED);
    assertEquals(closed.length, 1);

    // The new connection carries only the public subscription: neither
    // Alice's mailbox nor her gift wrap.
    const second = FakeSocket.all.at(-1)!;
    assert(second !== first);
    second.open();
    assertEquals(second.types(), ["REQ"]);
    assertEquals((second.sent[0][2] as { kinds: number[] }).kinds, [1]);
  },
});

Deno.test({
  name:
    "relay client: an authentication waiting for a challenge is not sent on the next connection",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const socket = FakeSocket.all.at(-1)!;
    const waiting = relay.authenticate(signerOf(alice));
    relay.useIdentity(bob);
    const next = FakeSocket.all.at(-1)!;
    assert(next !== socket);
    next.open();
    next.receive(["AUTH", "challenge-2"]);
    await tick();
    assertEquals(next.types().filter((t) => t === "AUTH"), []);
    // The waiter gives up on its own socket's time-out.
    waiting.catch(() => {});
  },
});
