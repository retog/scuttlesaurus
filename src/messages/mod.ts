/**
 * Private messages (NIP-17): the mailboxes of the people the node keeps
 * messages for.
 * The relay decides who has a mailbox and who may read it (NIP-42).
 * Contract: `docs/MESSAGES.md`.
 * @module
 */
export {
  expirationOf,
  FileMailbox,
  GIFT_WRAP_KIND,
  MAILBOX_FILE,
  MAX_MAILBOX_BYTES,
  MAX_MAILBOX_MESSAGES,
  MAX_WRAP_BYTES,
  openMailbox,
  recipientOf,
  sizeOf,
} from "./mailbox.ts";
export type { MailboxOptions } from "./mailbox.ts";
