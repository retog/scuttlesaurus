/**
 * Sending gift wraps to a relay over a connection of their own, for
 * `<ss-message>`: every wrap is sent, the `OK` answers are collected, and
 * when the relay asks for authentication (NIP-42, `auth-required:`) and an
 * {@link AuthSigner} is given, the client authenticates once and sends the
 * refused wraps again. Contract: `docs/MESSAGES.md`, "The element".
 *
 * @module
 */
import type { AddressedWrap } from "../../src/lib/private_messages.ts";
import {
  type AuthSigner,
  needsAuth,
  RelaySession,
  SESSION_TIMEOUT_MS,
} from "../../src/lib/relay_session.ts";

export type { AuthSigner };

/** What the relay answered for one recipient's gift wrap. */
export interface SendOutcome {
  recipient: string;
  ok: boolean;
  /** The relay's message, or why there is no answer. */
  message: string;
}

/**
 * Whether authenticating may turn a refusal into acceptance: one that asks
 * for it, or a proof of work or rate that authenticated members are spared
 * (the node sends its challenge with those too).
 */
export function authMayHelp(message: string | undefined): boolean {
  return needsAuth(message) || !!message?.startsWith("pow:") ||
    !!message?.startsWith("rate-limited:");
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
export async function sendWraps(
  url: string,
  wraps: readonly AddressedWrap[],
  options: SendOptions = {},
): Promise<SendOutcome[]> {
  const timeoutMs = options.timeoutMs ?? SESSION_TIMEOUT_MS;
  let session: RelaySession;
  try {
    session = await RelaySession.open(url, timeoutMs);
  } catch {
    return wraps.map(({ recipient }) => ({
      recipient,
      ok: false,
      message: "The node's relay could not be reached",
    }));
  }
  try {
    const answers = await Promise.all(
      wraps.map((w) => session.publish(w.wrap, timeoutMs)),
    );
    const refused = wraps
      .map((w, i) => ({ w, i }))
      .filter(({ i }) => !answers[i].ok && authMayHelp(answers[i].message));
    if (refused.length > 0 && options.auth) {
      let auth: { ok: boolean };
      try {
        auth = await session.authenticate(options.auth, timeoutMs);
      } catch {
        // Declined in the signer, for instance: the refusals stand.
        auth = { ok: false };
      }
      if (auth.ok) {
        const again = await Promise.all(
          refused.map(({ w }) => session.publish(w.wrap, timeoutMs)),
        );
        refused.forEach(({ i }, k) => answers[i] = again[k]);
      }
    }
    return wraps.map(({ recipient }, i) => ({ recipient, ...answers[i] }));
  } finally {
    session.close();
  }
}
