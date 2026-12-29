/**
 * Gift wraps of the inbox that could not be opened, with the reason, and the
 * memory of those that will not open on a later try either. Contract:
 * `docs/MESSAGES.md`, "In the web client".
 *
 * Opening a gift wrap asks the signer to decrypt twice, which a signer app
 * may show one by one. A gift wrap that failed for a lasting reason (it is
 * not for this key, it is damaged, its seal is forged) would fail the same
 * way on every visit, so its id is kept in the browser's storage, per
 * identity, and it is not handed to the signer again until the person asks
 * to try again. A failure that says nothing about the gift wrap — the signer
 * app did not answer, could not be reached, or the request was cancelled —
 * is shown but not remembered, so the next visit tries again.
 *
 * Only ids, the failed step and the reason are stored, never content.
 *
 * @module
 */
import type { OpenStep } from "./private_messages.ts";

/** A gift wrap that could not be opened. */
export interface UnopenedWrap {
  /** The id of the gift wrap. */
  id: string;
  /** Its `created_at` (randomized by the sender, up to two days early). */
  createdAt: number;
  step: OpenStep;
  /** The reason as the opener or the signer gave it. */
  reason: string;
  /** Whether it is remembered, so that it is not tried again unasked. */
  lasting: boolean;
}

/** Remembered gift wraps, per identity. */
export const MAX_REMEMBERED = 1000;

const KEY = "scuttlesaurus.messagesUnopened:";

/** Why a decryption by a remote signer failed without saying anything of the gift wrap. */
const PASSING_SIGNER_REASONS = new Set(["timeout", "unreachable", "cancelled"]);

/**
 * Whether a failure is the gift wrap's own and would recur: anything but a
 * signer app that did not answer, could not be reached, or was cancelled.
 * A signer app that answers with an error is taken at its word: signer apps
 * report a decryption that fails as an error answer.
 */
export function isLasting(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (
    cause instanceof Error && cause.name === "RemoteSignerError" &&
    PASSING_SIGNER_REASONS.has(String((cause as { reason?: unknown }).reason))
  ) {
    return false;
  }
  return true;
}

/** Describe a failure to open `wrap` (an `OpenError`, or anything thrown). */
export function describeFailure(
  wrap: { id: string; created_at: number },
  error: unknown,
): UnopenedWrap {
  const step = (error as { step?: unknown } | null)?.step;
  return {
    id: wrap.id,
    createdAt: wrap.created_at,
    step: typeof step === "string" ? step as OpenStep : "decrypt-seal",
    reason: error instanceof Error ? error.message : String(error),
    lasting: isLasting(error),
  };
}

function isUnopened(value: unknown): value is UnopenedWrap {
  const v = value as Partial<UnopenedWrap> | null;
  return typeof v === "object" && v !== null && typeof v.id === "string" &&
    typeof v.createdAt === "number" && typeof v.step === "string" &&
    typeof v.reason === "string";
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The gift wraps remembered for `me` in this browser, by id. */
export function rememberedUnopened(me: string): Map<string, UnopenedWrap> {
  const found = new Map<string, UnopenedWrap>();
  try {
    const value = JSON.parse(storage()?.getItem(KEY + me) ?? "[]");
    if (!Array.isArray(value)) return found;
    for (const item of value) {
      if (isUnopened(item)) found.set(item.id, { ...item, lasting: true });
    }
  } catch {
    // unreadable: nothing remembered
  }
  return found;
}

/** Remember `wrap` for `me`, if its failure is lasting; the newest are kept. */
export function rememberUnopened(me: string, wrap: UnopenedWrap): void {
  if (!wrap.lasting) return;
  const all = rememberedUnopened(me);
  all.delete(wrap.id);
  all.set(wrap.id, wrap);
  const kept = [...all.values()].slice(-MAX_REMEMBERED);
  try {
    storage()?.setItem(KEY + me, JSON.stringify(kept));
  } catch {
    // storage unavailable: tried again on the next visit
  }
}

/** Forget what is remembered for `me`, so that every gift wrap is tried again. */
export function forgetUnopened(me: string): void {
  try {
    storage()?.removeItem(KEY + me);
  } catch {
    // storage unavailable: nothing was remembered
  }
}

/** What a step means, for the person. */
export function stepLabel(step: OpenStep): string {
  switch (step) {
    case "not-a-wrap":
      return "not a gift wrap";
    case "decrypt-seal":
      return "could not be decrypted";
    case "seal":
      return "the seal is invalid";
    case "decrypt-message":
      return "the message inside could not be decrypted";
    case "message":
      return "the message is invalid";
  }
}
