/**
 * The signed-in person's private messages (NIP-17) in the web client: the
 * inbox read from the node's mailbox, conversations, what is unread, and
 * sending. Contract: `docs/MESSAGES.md`, "In the web client".
 *
 * The node keeps gift wraps for its owner and the members of its community
 * and serves them only to their recipient, authenticated with NIP-42. The
 * inbox is opened when the person first visits Messages (opening every gift
 * wrap asks the signer to decrypt twice, which a signer app may show) and
 * stays open for the rest of the session. Opened messages are kept in memory
 * only, never in the browser's storage.
 *
 * @module
 */
import { computed, signal } from "@preact/signals";
import type { Event } from "@nostr/tools/core";
import { getCommunityRole } from "./api.ts";
import { status } from "./node.ts";
import { toNpub } from "./nostr.ts";
import {
  CHAT_KIND,
  createRumor,
  GIFT_WRAP_KIND,
  type MessageSigner,
  openGiftWrap,
  roomOf,
  type Rumor,
  subjectOf,
  wrapMessage,
} from "./private_messages.ts";
import { publishAuthenticated, subscribe } from "./relay.ts";
import { crypt, session, signEvent } from "./session.ts";

/** One message of a conversation. */
export interface ChatMessage {
  /** The id of the message (the rumor), shared by all its gift wraps. */
  id: string;
  /** Gift wraps it came in (or went out in), for erasing. */
  wrapIds: string[];
  /** Who wrote it: the seal's signer. */
  sender: string;
  /** The participants besides the viewer, sorted; see {@link roomKey}. */
  room: string[];
  createdAt: number;
  content: string;
  subject?: string;
  /** Sent by the viewer. */
  outgoing: boolean;
  /** Sending: not yet answered, or what went wrong. */
  sending?: "pending" | { failed: string };
  /** Kind 15 (a file) and others: shown as not supported. */
  kind: number;
}

/** A conversation: the messages among one set of participants. */
export interface Conversation {
  key: string;
  participants: string[];
  /** Oldest first. */
  messages: ChatMessage[];
  last: ChatMessage;
  subject?: string;
  unread: boolean;
}

/** Where the inbox is. */
export type InboxState =
  | "idle"
  | "checking"
  | "no-mailbox"
  | "no-encryption"
  | "loading"
  | "ready"
  | "error";

export const inboxState = signal<InboxState>("idle");
export const inboxError = signal<string | undefined>(undefined);
/** Gift wraps that could not be opened (not for this key, or forged). */
export const unopened = signal(0);
const messages = signal<ReadonlyMap<string, ChatMessage>>(new Map());
const lastRead = signal<Readonly<Record<string, number>>>({});

/** The key of a conversation: its participants besides the viewer. */
export function roomKey(room: readonly string[]): string {
  return [...room].sort().join(",");
}

/** The in-app path of the conversation with `participants` (hex pubkeys). */
export function conversationPath(participants: readonly string[]): string {
  return `/messages/${[...participants].sort().map(toNpub).join(",")}`;
}

/** All conversations, the most recent first. */
export const conversations = computed<Conversation[]>(() => {
  const rooms = new Map<string, ChatMessage[]>();
  for (const message of messages.value.values()) {
    const key = roomKey(message.room);
    let list = rooms.get(key);
    if (!list) rooms.set(key, list = []);
    list.push(message);
  }
  const read = lastRead.value;
  return [...rooms.entries()].map(([key, list]) => {
    list.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const last = list[list.length - 1];
    const lastIncoming = list.findLast((m) => !m.outgoing);
    return {
      key,
      participants: last.room,
      messages: list,
      last,
      subject: list.findLast((m) => m.subject)?.subject,
      unread: lastIncoming !== undefined &&
        lastIncoming.createdAt > (read[key] ?? 0),
    };
  }).sort((a, b) => b.last.createdAt - a.last.createdAt);
});

/** Number of conversations with messages not read yet. */
export const unreadConversations = computed(() =>
  conversations.value.filter((c) => c.unread).length
);

/** The session's identity as a {@link MessageSigner}. */
export function sessionSigner(): MessageSigner {
  const pubkey = session.value?.pubkey;
  if (!pubkey) throw new Error("Sign in to send private messages");
  return {
    pubkey,
    signEvent,
    encrypt: (peer, text) => crypt("encrypt", peer, text),
    decrypt: (peer, text) => crypt("decrypt", peer, text),
  };
}

const READ_KEY = "scuttlesaurus.messagesRead:";

function loadRead(me: string): Record<string, number> {
  try {
    const value = JSON.parse(localStorage.getItem(READ_KEY + me) ?? "{}");
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}

/** Mark a conversation as read up to its latest message. */
export function markRead(conversation: Conversation): void {
  const me = session.value?.pubkey;
  if (!me) return;
  const at = conversation.last.createdAt;
  if ((lastRead.value[conversation.key] ?? 0) >= at) return;
  lastRead.value = { ...lastRead.value, [conversation.key]: at };
  try {
    localStorage.setItem(READ_KEY + me, JSON.stringify(lastRead.value));
  } catch {
    // storage unavailable: read marks last for this page view
  }
}

function put(message: ChatMessage): void {
  const next = new Map(messages.value);
  const known = next.get(message.id);
  if (known) {
    message = {
      ...known,
      ...message,
      wrapIds: [...new Set([...known.wrapIds, ...message.wrapIds])],
      // An answer from the node replaces "sending"; a copy that arrives
      // from the mailbox confirms it.
      sending: message.sending,
    };
  }
  next.set(message.id, message);
  messages.value = next;
}

function messageOf(
  rumor: Rumor,
  sender: string,
  me: string,
  wrapIds: string[],
): ChatMessage {
  return {
    id: rumor.id,
    wrapIds,
    sender,
    room: roomOf(rumor, me),
    createdAt: rumor.created_at,
    content: rumor.content,
    subject: subjectOf(rumor),
    outgoing: sender === me,
    kind: rumor.kind,
  };
}

let inbox: { pubkey: string; close: () => void } | undefined;

/** Close the inbox and forget its messages (on sign-out or a new identity). */
export function closeInbox(): void {
  inbox?.close();
  inbox = undefined;
  messages.value = new Map();
  unopened.value = 0;
  inboxState.value = "idle";
  inboxError.value = undefined;
}

/**
 * Whether the node keeps private messages for `pubkey`: messages are on and
 * they are its owner or a member of its community.
 */
export async function hasMailbox(pubkey: string): Promise<boolean> {
  if (status.value?.messages?.enabled === false) return false;
  if (status.value?.owner === pubkey) return true;
  const role = await getCommunityRole(pubkey);
  return role === "owner" || role === "moderator" || role === "member";
}

/**
 * Open the inbox of the signed-in person, once per session: authenticate
 * when the node asks (NIP-42), read the gift wraps of the mailbox, open them
 * and keep listening.
 */
export async function openInbox(): Promise<void> {
  const me = session.value?.pubkey;
  if (!me || session.value?.mode === "readonly") return;
  if (inbox?.pubkey === me) return;
  closeInbox();
  const opening = { pubkey: me, close: () => {} };
  inbox = opening;
  lastRead.value = loadRead(me);
  inboxState.value = "checking";
  let signer: MessageSigner;
  try {
    if (!(await hasMailbox(me))) {
      if (inbox === opening) inboxState.value = "no-mailbox";
      return;
    }
    signer = sessionSigner();
  } catch (error) {
    if (inbox === opening) {
      inboxState.value = "error";
      inboxError.value = error instanceof Error ? error.message : String(error);
    }
    return;
  }
  if (inbox !== opening) return;
  inboxState.value = "loading";
  const queue: Event[] = [];
  const seen = new Set<string>();
  let running = 0;
  const drain = () => {
    // A few at a time: a signer app answers one request after another.
    while (running < 3 && queue.length > 0) {
      const wrap = queue.shift()!;
      running++;
      openGiftWrap(wrap, signer)
        .then((opened) => {
          if (inbox !== opening) return;
          const kind = opened.rumor.kind;
          if (kind !== CHAT_KIND && kind !== 15) return;
          put(messageOf(opened.rumor, opened.sender, me, [wrap.id]));
        })
        .catch(() => {
          if (inbox === opening) unopened.value++;
        })
        .finally(() => {
          running--;
          drain();
        });
    }
  };
  opening.close = subscribe(
    [{ kinds: [GIFT_WRAP_KIND], "#p": [me] }],
    (wrap) => {
      if (wrap.kind !== GIFT_WRAP_KIND || seen.has(wrap.id)) return;
      seen.add(wrap.id);
      queue.push(wrap);
      drain();
    },
    {
      auth: signEvent,
      onEose: () => {
        if (inbox === opening) inboxState.value = "ready";
      },
      onClosed: (reason) => {
        if (inbox !== opening) return;
        inboxState.value = "error";
        inboxError.value = reason;
      },
    },
  );
}

/** What became of a message at each recipient. */
export interface SendResult {
  message: ChatMessage;
  /** Recipients whose gift wrap nobody took, with the reason. */
  failed: { recipient: string; reason: string }[];
}

/**
 * Send a private message to `participants` (besides the viewer) and a copy
 * to the viewer's own mailbox. Every gift wrap goes to the node, which keeps
 * those for its members and sends the others on to the recipients' relays
 * for private messages (kind 10050).
 */
export async function sendMessage(
  participants: readonly string[],
  content: string,
  subject?: string,
): Promise<SendResult> {
  const signer = sessionSigner();
  const me = signer.pubkey;
  const recipients = participants.length > 0 ? [...participants] : [me];
  const rumor = createRumor(me, recipients, content, { subject });
  const pending = {
    ...messageOf(rumor, me, me, []),
    sending: "pending" as const,
  };
  put(pending);
  const failed: SendResult["failed"] = [];
  try {
    const wraps = await wrapMessage(signer, rumor, { copyToSelf: true });
    await Promise.all(wraps.map(async ({ recipient, wrap }) => {
      try {
        await publishAuthenticated(wrap, signEvent);
      } catch (error) {
        failed.push({
          recipient,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }));
    const others = wraps.filter((w) => w.recipient !== me);
    const reached = others.length === 0 ||
      others.some((w) => !failed.some((f) => f.recipient === w.recipient));
    const sent: ChatMessage = {
      ...pending,
      wrapIds: wraps.map((w) => w.wrap.id),
      sending: reached ? undefined : {
        failed: failed.map((f) => f.reason).join("; "),
      },
    };
    put(sent);
    return { message: sent, failed };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const broken = { ...pending, sending: { failed: reason } };
    put(broken);
    return { message: broken, failed: [{ recipient: "", reason }] };
  }
}

/** Forget a message that could not be sent. */
export function dismissMessage(id: string): void {
  if (!messages.value.has(id)) return;
  const next = new Map(messages.value);
  next.delete(id);
  messages.value = next;
}

/** Remove the messages of a conversation from the view (after erasing). */
export function forgetConversation(key: string): void {
  const next = new Map(messages.value);
  for (const [id, message] of next) {
    if (roomKey(message.room) === key) next.delete(id);
  }
  messages.value = next;
}
