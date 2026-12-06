/**
 * Sending gift wraps to a relay over a connection of their own, for
 * `<ss-message>`: every wrap is sent, the `OK` answers are collected, and
 * when the relay asks for authentication (NIP-42, `auth-required:`) and an
 * {@link AuthSigner} is given, the client authenticates once and sends the
 * refused wraps again. Contract: `docs/MESSAGES.md`, "The element".
 *
 * @module
 */
import type { Event, EventTemplate } from "@nostr/tools/core";
import type { AddressedWrap } from "../../src/lib/private_messages.ts";

/** Kind of an authentication event (NIP-42). */
export const AUTH_KIND = 22242;
/** How long to wait for the connection and for each round of answers. */
export const SEND_TIMEOUT_MS = 15_000;

/** Signs the authentication event (as the viewer). */
export type AuthSigner = (template: EventTemplate) => Promise<Event>;

/** What the relay answered for one recipient's gift wrap. */
export interface SendOutcome {
  recipient: string;
  ok: boolean;
  /** The relay's message, or why there is no answer. */
  message: string;
}

/** Options of {@link sendWraps}. */
export interface SendOptions {
  /** Authenticate with this signer when the relay asks; otherwise refuse. */
  auth?: AuthSigner;
  timeoutMs?: number;
}

/**
 * Send `wraps` to the relay at `url` and resolve to the answer for each, in
 * order. Never rejects: a connection that fails or a relay that does not
 * answer gives outcomes with `ok` false.
 */
export function sendWraps(
  url: string,
  wraps: readonly AddressedWrap[],
  options: SendOptions = {},
): Promise<SendOutcome[]> {
  const timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;
  return new Promise((resolve) => {
    const answers = new Map<string, { ok: boolean; message: string }>();
    const waiting = new Map<string, () => void>();
    let challenge: string | undefined;
    let challenged: (() => void) | undefined;
    let ws: WebSocket;

    const finish = (fallback: string) => {
      for (const wake of waiting.values()) wake();
      waiting.clear();
      try {
        ws?.close();
      } catch {
        // already closed
      }
      resolve(wraps.map(({ recipient, wrap }) => {
        const answer = answers.get(wrap.id);
        return answer
          ? { recipient, ...answer }
          : { recipient, ok: false, message: fallback };
      }));
    };

    /** Send `events` and wait for their answers (or the timeout). */
    const round = (events: Event[]) =>
      Promise.all(events.map((event) =>
        new Promise<void>((done) => {
          const timer = setTimeout(done, timeoutMs);
          waiting.set(event.id, () => {
            clearTimeout(timer);
            done();
          });
          ws.send(JSON.stringify(
            event.kind === AUTH_KIND ? ["AUTH", event] : ["EVENT", event],
          ));
        })
      ));

    const run = async () => {
      await round(wraps.map((w) => w.wrap));
      const refused = wraps.filter((w) =>
        answers.get(w.wrap.id)?.ok === false &&
        answers.get(w.wrap.id)!.message.startsWith("auth-required:")
      );
      if (refused.length > 0 && options.auth) {
        if (!challenge) {
          await new Promise<void>((done) => {
            const timer = setTimeout(done, timeoutMs);
            challenged = () => {
              clearTimeout(timer);
              done();
            };
          });
        }
        if (challenge) {
          const auth = await options.auth({
            kind: AUTH_KIND,
            created_at: Math.floor(Date.now() / 1000),
            tags: [["relay", url], ["challenge", challenge]],
            content: "",
          });
          await round([auth]);
          if (answers.get(auth.id)?.ok) {
            for (const w of refused) answers.delete(w.wrap.id);
            await round(refused.map((w) => w.wrap));
          }
        }
      }
      finish("The node did not answer in time");
    };

    try {
      ws = new WebSocket(url);
    } catch {
      finish("The node's relay could not be reached");
      return;
    }
    const opening = setTimeout(
      () => finish("The node's relay could not be reached"),
      timeoutMs,
    );
    ws.onopen = () => {
      clearTimeout(opening);
      run().catch((error) =>
        finish(error instanceof Error ? error.message : String(error))
      );
    };
    ws.onerror = () => {
      clearTimeout(opening);
      finish("The node's relay could not be reached");
    };
    ws.onclose = () => {
      clearTimeout(opening);
      finish("The connection to the node's relay closed");
    };
    ws.onmessage = (message) => {
      let data: unknown;
      try {
        data = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      if (data[0] === "AUTH" && typeof data[1] === "string") {
        challenge = data[1];
        challenged?.();
      } else if (data[0] === "OK" && typeof data[1] === "string") {
        answers.set(data[1], {
          ok: data[2] === true,
          message: typeof data[3] === "string" ? data[3] : "",
        });
        waiting.get(data[1])?.();
        waiting.delete(data[1]);
      }
    };
  });
}
