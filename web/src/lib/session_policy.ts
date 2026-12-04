/**
 * Where `session.ts` keeps the identity, and which identity modes it allows.
 *
 * The web client uses the defaults. The element library (`web/elements/`)
 * shares the web client's session on-site and has a session of its own
 * off-site, without the `local` mode (contract: `docs/SITES.md`, 2.4 and
 * 2.17). The library sets the policy in a module that is evaluated before
 * `session.ts` (see `web/elements/core/policy.ts`), because `session.ts`
 * restores the stored session when it is first evaluated.
 *
 * @module
 */

/** Storage and modes of the session. */
export interface SessionPolicy {
  /** Prefix of the `localStorage` keys: `<prefix>session`, `<prefix>secretKey`, `<prefix>remote`. */
  prefix: string;
  /** Whether a secret key may be kept in this browser (`local` mode). */
  allowLocal: boolean;
}

/** The web client's policy. */
export const WEB_CLIENT_POLICY: Readonly<SessionPolicy> = {
  prefix: "scuttlesaurus.",
  allowLocal: true,
};

/** The policy in force. Change it only before `session.ts` is evaluated. */
export const sessionPolicy: SessionPolicy = { ...WEB_CLIENT_POLICY };
