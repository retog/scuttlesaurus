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
 * Other relays: people's apps may also deliver to the other relays in the
 * person's kind 10050 list. The client checks those when asked, or each time
 * the inbox opens if the person chose so (off by default), and puts what it
 * finds into the node's mailbox (on by default), so that afterwards the node
 * has everything. See `docs/MESSAGES.md`, "Other relays".
 *
 * @module
 */
import { computed, signal } from "@preact/signals";
import type { Event } from "@nostr/tools/core";
import { mine } from "../../elements/discussion/pow.ts";
import { getCommunityRole } from "./api.ts";
import {
  fetchGiftWraps,
  otherMessageRelays,
  sinceFor,
} from "./message_relays.ts";
import { status } from "./node.ts";
import { toNpub } from "./nostr.ts";
import {
  CHAT_KIND,
  createRumor,
  GIFT_WRAP_KIND,
  MESSAGE_RELAYS_KIND,
  type MessageSigner,
  openGiftWrap,
  reachedAny,
  roomOf,
  type Rumor,
  subjectOf,
  wrapMessage,
  type WrapPreparer,
} from "./private_messages.ts";
import {
  authenticate,
  fetchEvents,
  publishAuthenticated,
  subscribe,
} from "./relay.ts";
import { crypt, session, signEvent } from "./session.ts";
import {
  describeFailure,
  forgetUnopened,
  rememberedUnopened,
  rememberUnopened,
  type UnopenedWrap,
} from "./unopened.ts";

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
/**
 * Gift wraps that could not be opened, with the reason, oldest failure
 * first; see `unopened.ts`.
 */
export const unopened = signal<readonly UnopenedWrap[]>([]);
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

/** Choices about other relays, per identity and browser. */
export interface MessagePrefs {
  /** Check the other relays of the kind 10050 list when the inbox opens. */
  checkOnOpen: boolean;
  /** Put gift wraps found on other relays into the node's mailbox. */
  keepAtNode: boolean;
}

/** The defaults: check only when asked; keep at the node. */
export const DEFAULT_PREFS: MessagePrefs = {
  checkOnOpen: false,
  keepAtNode: true,
};

const PREFS_KEY = "scuttlesaurus.messagesPrefs:";
const CHECKED_KEY = "scuttlesaurus.messagesChecked:";
const ERASED_KEY = "scuttlesaurus.messagesErased:";
/** Erased gift wraps remembered, so that a check does not bring them back. */
const MAX_ERASED = 5000;

function readJson<T>(key: string, fallback: T): T {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return value === null || typeof value !== "object" ? fallback : value;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable: kept for this page view only
  }
}

/** The signed-in person's choices about other relays. */
export const messagePrefs = signal<MessagePrefs>(DEFAULT_PREFS);

/** The choices of `me` stored in this browser, or the defaults. */
export function loadPrefs(me: string): MessagePrefs {
  const stored = readJson<Partial<MessagePrefs>>(PREFS_KEY + me, {});
  return {
    checkOnOpen: typeof stored.checkOnOpen === "boolean"
      ? stored.checkOnOpen
      : DEFAULT_PREFS.checkOnOpen,
    keepAtNode: typeof stored.keepAtNode === "boolean"
      ? stored.keepAtNode
      : DEFAULT_PREFS.keepAtNode,
  };
}

/** Change the choices of the signed-in person (kept in this browser). */
export function setMessagePrefs(change: Partial<MessagePrefs>): void {
  const me = session.value?.pubkey;
  if (!me) return;
  messagePrefs.value = { ...loadPrefs(me), ...change };
  writeJson(PREFS_KEY + me, messagePrefs.value);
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
    // A time in the future would keep a conversation at the top of the
    // list: no message is newer than now.
    createdAt: Math.min(rumor.created_at, Math.floor(Date.now() / 1000)),
    content: rumor.content,
    subject: subjectOf(rumor),
    outgoing: sender === me,
    kind: rumor.kind,
  };
}

interface Inbox {
  pubkey: string;
  close: () => void;
  /** Take a gift wrap in: open and show it, once. */
  ingest: (wrap: Event) => void;
  /** Gift wraps the node's mailbox has. */
  atNode: Set<string>;
  /** Whether the other relays were checked on opening already. */
  checkedOnOpen: boolean;
  /** Gift wraps that could not be opened, kept to try them again. */
  failed: Map<string, Event>;
  /** Open the gift wraps in {@link Inbox.failed} again. */
  retry: () => void;
}

let inbox: Inbox | undefined;

/** Close the inbox and forget its messages (on sign-out or a new identity). */
export function closeInbox(): void {
  inbox?.close();
  inbox = undefined;
  messages.value = new Map();
  unopened.value = [];
  otherRelaysCheck.value = { status: "idle" };
  inboxState.value = "idle";
  inboxError.value = undefined;
}

/**
 * The proof of work, in bits, the node asks of gift wraps from `pubkey`:
 * none for its members, otherwise what its status says.
 */
async function powBitsFor(pubkey: string): Promise<number> {
  const bits = status.value?.messages?.powBits ?? 0;
  if (bits <= 0) return 0;
  try {
    return (await isMember(pubkey)) ? 0 : bits;
  } catch {
    return bits;
  }
}

async function isMember(pubkey: string): Promise<boolean> {
  if (status.value?.owner === pubkey) return true;
  const role = await getCommunityRole(pubkey);
  return role === "owner" || role === "moderator" || role === "member";
}

/**
 * Whether the node keeps private messages for `pubkey`: messages are on and
 * they are its owner or a member of its community.
 */
export async function hasMailbox(pubkey: string): Promise<boolean> {
  // A loaded status without `messages` is an older node: no mailbox.
  if (status.value && status.value.messages?.enabled !== true) return false;
  return await isMember(pubkey);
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
  const opening: Inbox = {
    pubkey: me,
    close: () => {},
    ingest: () => {},
    atNode: new Set(),
    checkedOnOpen: false,
    failed: new Map(),
    retry: () => {},
  };
  inbox = opening;
  lastRead.value = loadRead(me);
  messagePrefs.value = loadPrefs(me);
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
  const seen = new Set<string>(erasedWraps(me));
  // Gift wraps that failed for a lasting reason on an earlier visit: shown
  // as unopened when they arrive, but not handed to the signer again.
  const remembered = rememberedUnopened(me);
  const fail = (wrap: Event, failure: UnopenedWrap) => {
    opening.failed.set(wrap.id, wrap);
    unopened.value = [
      ...unopened.value.filter((u) => u.id !== wrap.id),
      failure,
    ];
  };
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
        .catch((error) => {
          if (inbox !== opening) return;
          const failure = describeFailure(wrap, error);
          fail(wrap, failure);
          rememberUnopened(me, failure);
        })
        .finally(() => {
          running--;
          drain();
        });
    }
  };
  opening.ingest = (wrap) => {
    if (wrap.kind !== GIFT_WRAP_KIND || seen.has(wrap.id)) return;
    seen.add(wrap.id);
    const known = remembered.get(wrap.id);
    if (known) {
      fail(wrap, known);
      return;
    }
    queue.push(wrap);
    drain();
  };
  opening.retry = () => {
    forgetUnopened(me);
    remembered.clear();
    const again = [...opening.failed.values()];
    opening.failed.clear();
    unopened.value = [];
    queue.push(...again);
    drain();
  };
  opening.close = subscribe(
    [{ kinds: [GIFT_WRAP_KIND], "#p": [me] }],
    (wrap) => {
      opening.atNode.add(wrap.id);
      opening.ingest(wrap);
    },
    {
      auth: signEvent,
      onEose: () => {
        if (inbox !== opening) return;
        inboxState.value = "ready";
        if (!opening.checkedOnOpen && messagePrefs.value.checkOnOpen) {
          opening.checkedOnOpen = true;
          void checkOtherRelays();
        }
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
    // A node takes gift wraps from someone who is not one of its members
    // only with a proof of work; members need none.
    const bits = await powBitsFor(me);
    const prepare: WrapPreparer | undefined = bits > 0
      ? (template, pubkey) => mine(template, pubkey, bits)
      : undefined;
    const wraps = await wrapMessage(signer, rumor, {
      copyToSelf: true,
      prepare,
    });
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
    // Reached when a gift wrap for somebody else arrived, or, for a note to
    // oneself, the copy did.
    const others = wraps.filter((w) => w.recipient !== me);
    const reached = reachedAny(others.length > 0 ? others : wraps, failed);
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

/**
 * Try the gift wraps that could not be opened again, those remembered from
 * earlier visits included (they are forgotten first).
 */
export function retryUnopened(): void {
  inbox?.retry();
}

/** Forget a message that could not be sent. */
export function dismissMessage(id: string): void {
  if (!messages.value.has(id)) return;
  const next = new Map(messages.value);
  next.delete(id);
  messages.value = next;
}

/**
 * Remove the messages of a conversation from the view, after erasing them
 * from the mailbox. Their gift wraps are remembered in this browser, so that
 * a check of other relays does not bring them back.
 */
export function forgetConversation(key: string): void {
  const next = new Map(messages.value);
  const erased: string[] = [];
  for (const [id, message] of next) {
    if (roomKey(message.room) !== key) continue;
    next.delete(id);
    erased.push(...message.wrapIds);
  }
  messages.value = next;
  const me = session.value?.pubkey;
  if (me && erased.length > 0) {
    const all = [...new Set([...erasedWraps(me), ...erased])];
    writeJson(ERASED_KEY + me, all.slice(-MAX_ERASED));
  }
}

function erasedWraps(me: string): string[] {
  const value = readJson<unknown>(ERASED_KEY + me, []);
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** Where the check of other relays is. */
export type OtherRelaysCheck =
  | { status: "idle" }
  | { status: "checking"; relays: string[] }
  | {
    status: "done";
    relays: string[];
    /** Gift wraps that were new to this inbox. */
    found: number;
    /** Of those, put into the node's mailbox. */
    kept: number;
    /** Why some could not be put there. */
    notKept: string[];
    /** Relays that could not be read, with the reason. */
    failed: { relay: string; error: string }[];
  };

export const otherRelaysCheck = signal<OtherRelaysCheck>({ status: "idle" });

/** The other relays of the signed-in person's kind 10050 list, as stored at the node. */
export async function loadOtherRelays(me: string): Promise<string[]> {
  const lists = await fetchEvents([
    { kinds: [MESSAGE_RELAYS_KIND], authors: [me], limit: 1 },
  ]);
  const newest = lists.sort((a, b) => b.created_at - a.created_at)[0];
  return otherMessageRelays(newest, status.value?.relayUrl);
}

/**
 * Read the gift wraps for the signed-in person from the other relays of
 * their kind 10050 list, authenticating where asked, show the new ones and,
 * with {@link MessagePrefs.keepAtNode}, put them into the node's mailbox.
 * Needs the inbox open. Results are in {@link otherRelaysCheck}.
 */
export async function checkOtherRelays(): Promise<void> {
  const current = inbox;
  const me = current?.pubkey;
  if (!current || !me || otherRelaysCheck.value.status === "checking") return;
  otherRelaysCheck.value = { status: "checking", relays: [] };
  let relays: string[];
  try {
    relays = await loadOtherRelays(me);
  } catch (error) {
    if (inbox !== current) return;
    otherRelaysCheck.value = {
      status: "done",
      relays: [],
      found: 0,
      kept: 0,
      notKept: [],
      failed: [{
        relay: "",
        error: error instanceof Error ? error.message : String(error),
      }],
    };
    return;
  }
  if (inbox !== current) return;
  otherRelaysCheck.value = { status: "checking", relays };
  const checked = readJson<Record<string, number>>(CHECKED_KEY + me, {});
  const startedAt = Math.floor(Date.now() / 1000);
  const results = await Promise.all(
    relays.map((relay) =>
      fetchGiftWraps(relay, me, signEvent, { since: sinceFor(checked[relay]) })
    ),
  );
  if (inbox !== current) return;
  const erased = new Set(erasedWraps(me));
  const fresh = new Map<string, Event>();
  const failed: { relay: string; error: string }[] = [];
  for (const result of results) {
    if (result.error) failed.push({ relay: result.relay, error: result.error });
    else checked[result.relay] = startedAt;
    for (const wrap of result.wraps) {
      if (!erased.has(wrap.id)) fresh.set(wrap.id, wrap);
    }
  }
  writeJson(CHECKED_KEY + me, checked);
  let found = 0;
  for (const wrap of fresh.values()) {
    if (!current.atNode.has(wrap.id)) found++;
    current.ingest(wrap);
  }
  let kept = 0;
  const notKept = new Set<string>();
  const toKeep = [...fresh.values()].filter((w) => !current.atNode.has(w.id));
  if (messagePrefs.value.keepAtNode && toKeep.length > 0) {
    // As an authenticated member, without proof of work or rate limit. The
    // inbox's subscription has authenticated this connection already.
    await authenticate(signEvent).catch(() => undefined);
    for (const wrap of toKeep) {
      try {
        await publishAuthenticated(wrap, signEvent);
        current.atNode.add(wrap.id);
        kept++;
      } catch (error) {
        notKept.add(error instanceof Error ? error.message : String(error));
      }
    }
  }
  if (inbox !== current) return;
  otherRelaysCheck.value = {
    status: "done",
    relays,
    found,
    kept,
    notKept: [...notKept],
    failed,
  };
}
