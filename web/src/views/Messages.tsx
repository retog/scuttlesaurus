/**
 * Private messages (NIP-17): the conversations of the signed-in person, and
 * one conversation with its messages and a composer. `/messages` lists them;
 * `/messages/<npub>[,<npub>…]` opens the conversation with those people (a
 * new one if there is none yet). Contract: `docs/MESSAGES.md`, "In the web
 * client".
 *
 * @module
 */
import { ArrowLeft, Lock, Mail, RefreshCw, Send } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AuthorName } from "../components/AuthorName.tsx";
import { Avatar } from "../components/Avatar.tsx";
import { Button, IconButton } from "../components/Button.tsx";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { NoteContent } from "../components/NoteContent.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { Spinner } from "../components/Spinner.tsx";
import { Timestamp } from "../components/Timestamp.tsx";
import { toast } from "../components/Toast.tsx";
import { eraseMessages } from "../lib/api.ts";
import { useAsync, useDocumentTitle } from "../lib/hooks.ts";
import {
  type ChatMessage,
  checkOtherRelays,
  type Conversation,
  conversationPath,
  conversations,
  dismissMessage,
  forgetConversation,
  inboxError,
  inboxState,
  loadOtherRelays,
  markRead,
  openInbox,
  otherRelaysCheck,
  retryUnopened,
  roomKey,
  sendMessage,
  unopened,
} from "../lib/messages.ts";
import { stepLabel } from "../lib/unopened.ts";
import { distanceOf } from "../lib/node.ts";
import { parsePubkey } from "../lib/nostr.ts";
import { displayNameOf, useProfile } from "../lib/profiles.ts";
import { Link, navigate, useRoute } from "../lib/router.tsx";
import { canEncrypt, session } from "../lib/session.ts";
import { openLogin } from "../lib/ui.ts";

/** The participants named in a conversation path, or `null` if one is bad. */
function participantsOf(param: string): string[] | null {
  const keys = param.split(",").map((part) => parsePubkey(part.trim()));
  if (keys.length === 0 || keys.some((key) => key === null)) return null;
  return [...new Set(keys as string[])].sort();
}

function excerpt(text: string): string {
  const plain = text.replace(/\s+/g, " ").trim();
  return plain.length > 120 ? `${plain.slice(0, 117)}…` : plain;
}

function Names({ pubkeys }: { pubkeys: readonly string[] }) {
  return (
    <span class="conversation__names">
      {pubkeys.map((pubkey, i) => (
        <span key={pubkey}>
          {i > 0 && ", "}
          <AuthorName pubkey={pubkey} plain showNip05={false} />
        </span>
      ))}
    </span>
  );
}

function Outside({ pubkeys }: { pubkeys: readonly string[] }) {
  const me = session.value?.pubkey;
  const strangers = pubkeys.filter((p) =>
    p !== me && distanceOf(p) === undefined
  );
  if (strangers.length === 0) return null;
  return (
    <span
      class="conversation__outside"
      title="Not within the hops this node replicates. A form on a website may send from a one-time key."
    >
      outside your network
    </span>
  );
}

function ConversationRow({ conversation }: { conversation: Conversation }) {
  const { participants, last, subject, unread } = conversation;
  const href = conversationPath(participants);
  return (
    <Link
      class={`card conversation${unread ? " conversation--unread" : ""}`}
      to={href}
    >
      <span class="conversation__avatar">
        <Avatar pubkey={participants[0]} size={44} />
        {unread && <span class="unread-dot" />}
      </span>
      <span class="conversation__body">
        <span class="conversation__line">
          <Names pubkeys={participants} />
          <Outside pubkeys={participants} />
        </span>
        {subject && <span class="conversation__subject">{subject}</span>}
        <span class="conversation__excerpt">
          {last.outgoing && <span class="muted">You:</span>}{" "}
          {last.kind === 14 ? excerpt(last.content) : "A file"}
        </span>
      </span>
      <span class="conversation__time">
        {unread && <span class="visually-hidden">Unread.</span>}
        <Timestamp createdAt={last.createdAt} />
      </span>
    </Link>
  );
}

function InboxStatus() {
  const state = inboxState.value;
  if (state === "checking" || state === "loading" || state === "idle") {
    return <Spinner label="Opening your messages" />;
  }
  if (state === "no-mailbox") {
    return (
      <EmptyState title="No mailbox on this node" icon={<Mail size={36} />}>
        This node keeps private messages for its owner and the members of its
        community. Use a node of your own, or ask to join this community.
      </EmptyState>
    );
  }
  if (state === "error") {
    return (
      <EmptyState
        title="Your messages could not be opened"
        tone="error"
        icon={<Mail size={36} />}
      >
        {inboxError.value ?? "The node did not answer."}
      </EmptyState>
    );
  }
  return null;
}

function List() {
  const list = conversations.value;
  const state = inboxState.value;
  const [to, setTo] = useState("");
  const start = (event: Event) => {
    event.preventDefault();
    const participants = participantsOf(to);
    if (!participants) {
      toast("That is not an npub or a public key", "error");
      return;
    }
    navigate(conversationPath(participants));
  };
  if (state !== "ready" && state !== "loading") return <InboxStatus />;
  return (
    <>
      <form class="message-start" onSubmit={start}>
        <input
          class="field__input"
          value={to}
          onInput={(e) => setTo((e.target as HTMLInputElement).value)}
          placeholder="npub1… of the person to write to"
          aria-label="Write to (npub, several separated by commas)"
        />
        <Button type="submit" variant="secondary" icon={<Send size={16} />}>
          Write
        </Button>
      </form>
      {state === "loading" && list.length === 0 && (
        <Spinner label="Opening your messages" />
      )}
      {state === "ready" && list.length === 0
        ? (
          <EmptyState title="No messages yet" icon={<Mail size={36} />}>
            Private messages to you, and those you send, show up here. Open a
            profile and choose Message, or enter an npub above.
          </EmptyState>
        )
        : (
          <div class="conversations">
            {list.map((c) => <ConversationRow key={c.key} conversation={c} />)}
          </div>
        )}
      <Unopened />
      {state === "ready" && <OtherRelays />}
    </>
  );
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What the last check of the other relays found, in words. */
function checkSummary(): string | undefined {
  const check = otherRelaysCheck.value;
  if (check.status !== "done") return undefined;
  if (check.relays.length === 0 && check.failed.length === 0) {
    return "Your list of relays for private messages names no other relay.";
  }
  const parts = [
    check.found === 0
      ? `No new messages on ${plural(check.relays.length, "relay", "relays")}.`
      : `${
        plural(check.found, "new message", "new messages")
      } on your other relays.`,
  ];
  if (check.kept > 0) {
    parts.push(
      check.kept === check.found
        ? "They are now kept in your mailbox here."
        : `${check.kept} of them are now kept in your mailbox here.`,
    );
  }
  if (check.notKept.length > 0) {
    parts.push(`Not all could be kept here: ${check.notKept.join("; ")}.`);
  }
  for (const { relay, error } of check.failed) {
    parts.push(relay ? `${relay}: ${error}.` : `${error}.`);
  }
  return parts.join(" ");
}

/**
 * The gift wraps that could not be opened: how many, and on opening the
 * details, each with its id, date and reason, and a way to try them again.
 */
function Unopened() {
  const list = unopened.value;
  if (list.length === 0) return null;
  const remembered = list.filter((u) => u.lasting).length;
  return (
    <details class="messages-note unopened">
      <summary>
        {plural(list.length, "message", "messages")}{" "}
        in your mailbox could not be opened.
      </summary>
      <ul class="unopened__list">
        {list.map((u) => (
          <li key={u.id} class="unopened__item">
            <code title={u.id}>{u.id.slice(0, 12)}…</code>{" "}
            <Timestamp createdAt={u.createdAt} />: {stepLabel(u.step)}
            <span class="unopened__reason">{u.reason}</span>
          </li>
        ))}
      </ul>
      <p class="unopened__hint">
        A gift wrap that cannot be decrypted is usually not for this key: the
        sender's app wrapped it for another one.
        {remembered > 0 &&
          ` ${
            remembered === list.length
              ? "These are"
              : "Those that would fail again are"
          } not given to your signer again on your next visit.`}
      </p>
      <Button
        variant="secondary"
        size="sm"
        icon={<RefreshCw size={16} />}
        onClick={retryUnopened}
      >
        Try again
      </Button>
    </details>
  );
}

/**
 * Checking the other relays of the viewer's kind 10050 list, now and then
 * (`docs/MESSAGES.md`, "Other relays"). Shown when the list names some.
 */
function OtherRelays() {
  const me = session.value?.pubkey;
  const relays = useAsync(
    () => (me ? loadOtherRelays(me) : Promise.resolve([])),
    [me],
  );
  const check = otherRelaysCheck.value;
  const count = relays.data?.length ?? 0;
  if (count === 0 && check.status === "idle") return null;
  const summary = checkSummary();
  return (
    <div class="other-relays">
      <Button
        variant="secondary"
        size="sm"
        icon={<RefreshCw size={16} />}
        loading={check.status === "checking"}
        onClick={() => void checkOtherRelays()}
      >
        Check my other relays
      </Button>
      <p class="messages-note other-relays__result" role="status">
        {check.status === "checking"
          ? `Checking ${
            plural(check.relays.length || count, "relay", "relays")
          }…`
          : summary ??
            `Messages may also wait on ${
              plural(count, "other relay", "other relays")
            } of your list.`}
      </p>
    </div>
  );
}

function Bubble({ message }: { message: ChatMessage }) {
  const failed = typeof message.sending === "object"
    ? message.sending.failed
    : undefined;
  const sender = useProfile(message.sender);
  return (
    <li
      class={`bubble${message.outgoing ? " bubble--out" : ""}${
        failed ? " bubble--failed" : ""
      }`}
    >
      {!message.outgoing && message.room.length > 1 && (
        <span class="bubble__sender">
          {displayNameOf(sender, message.sender)}
        </span>
      )}
      {message.kind === 14
        ? <NoteContent content={message.content} noMedia />
        : <p class="muted">A file, which this client does not show.</p>}
      <span class="bubble__meta">
        {message.sending === "pending"
          ? "Sending…"
          : <Timestamp createdAt={message.createdAt} />}
      </span>
      {failed && (
        <span class="bubble__error">
          Not delivered: {failed}{" "}
          <button
            type="button"
            class="link-button"
            onClick={() => dismissMessage(message.id)}
          >
            Dismiss
          </button>
        </span>
      )}
    </li>
  );
}

function Thread({ participants }: { participants: string[] }) {
  const me = session.value!.pubkey;
  const key = roomKey(participants);
  const conversation = conversations.value.find((c) => c.key === key);
  const [text, setText] = useState("");
  const [subject, setSubject] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (conversation) markRead(conversation);
    end.current?.scrollIntoView({ block: "end" });
  }, [conversation?.last.id]);

  const send = async (event?: Event) => {
    event?.preventDefault();
    const content = text.trim();
    if (!content || busy) return;
    setBusy(true);
    setText("");
    try {
      const recipients = participants.filter((p) => p !== me);
      const result = await sendMessage(
        recipients,
        content,
        conversation ? undefined : subject.trim() || undefined,
      );
      const others = result.failed.filter((f) => f.recipient !== me);
      if (typeof result.message.sending === "object") {
        toast("The message was not delivered", "error");
      } else if (others.length > 0) {
        toast(
          `Not delivered to ${others.length} of ${recipients.length}`,
          "error",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const erase = async () => {
    if (!conversation) return;
    const ids = conversation.messages.flatMap((m) => m.wrapIds);
    for (let i = 0; i < ids.length; i += 500) {
      await eraseMessages(ids.slice(i, i + 500));
    }
    forgetConversation(key);
    toast("Erased from your mailbox on this node", "success");
    navigate("/messages");
  };

  return (
    <div class="thread-view">
      <header class="thread-view__header">
        <IconButton
          label="All messages"
          to="/messages"
          icon={<ArrowLeft size={20} />}
        />
        <Avatar pubkey={participants[0]} size={36} />
        <div class="thread-view__who">
          <span class="thread-view__names">
            {participants.map((p, i) => (
              <span key={p}>
                {i > 0 && ", "}
                <AuthorName pubkey={p} showNip05={false} />
              </span>
            ))}
          </span>
          {conversation?.subject && (
            <span class="messages-note">{conversation.subject}</span>
          )}
        </div>
        <Outside pubkeys={participants} />
      </header>
      {inboxState.value !== "ready" && inboxState.value !== "loading"
        ? <InboxStatus />
        : (
          <ol class="bubbles" aria-live="polite">
            {(conversation?.messages ?? []).map((m) => (
              <Bubble key={m.id} message={m} />
            ))}
            <li ref={end} class="bubbles__end" aria-hidden="true" />
          </ol>
        )}
      {!conversation && inboxState.value === "ready" && (
        <p class="messages-note thread-view__hint">
          <Lock size={14} aria-hidden="true" />{" "}
          Only you and the people above can read what you write here (NIP-17).
          Who writes to whom is hidden too.
        </p>
      )}
      <form class="message-composer" onSubmit={send}>
        {!conversation && (
          <input
            class="field__input"
            value={subject}
            onInput={(e) => setSubject((e.target as HTMLInputElement).value)}
            placeholder="Subject (optional)"
            aria-label="Subject"
          />
        )}
        <div class="message-composer__row">
          <textarea
            class="field__input"
            rows={2}
            value={text}
            placeholder="Write a private message"
            aria-label="Message"
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void send();
            }}
          />
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={!text.trim()}
            icon={<Send size={16} />}
          >
            Send
          </Button>
        </div>
      </form>
      {conversation && (
        <div class="thread-view__footer">
          <ConfirmButton
            label="Erase conversation"
            question="Erase these messages from your mailbox on this node? Copies the others hold are not affected."
            onConfirm={erase}
          />
        </div>
      )}
    </div>
  );
}

/** The Messages view. */
export default function MessagesView() {
  const route = useRoute();
  const current = session.value;
  const param = route.params.room;
  useDocumentTitle("Messages");
  useEffect(() => {
    if (current && current.mode !== "readonly" && canEncrypt()) {
      void openInbox();
    }
  }, [current?.pubkey, current?.mode]);

  if (!current) {
    return (
      <div class="page">
        <PageHeader title="Messages" />
        <EmptyState
          title="Sign in to read your messages"
          icon={<Mail size={36} />}
          action={
            <Button variant="primary" onClick={openLogin}>Sign in</Button>
          }
        >
          Private messages are end-to-end encrypted (NIP-17): only you and the
          people you write with can read them.
        </EmptyState>
      </div>
    );
  }
  if (current.mode === "readonly" || !canEncrypt()) {
    return (
      <div class="page">
        <PageHeader title="Messages" />
        <EmptyState
          title="Your key cannot open messages"
          icon={<Lock size={36} />}
        >
          {current.mode === "readonly"
            ? "You are signed in with a public key only. Sign in with a key, a signer app or an extension to read and send private messages."
            : "Your Nostr extension does not offer NIP-44 encryption, which private messages need. Use a signer app or an extension that does."}
        </EmptyState>
      </div>
    );
  }
  if (param !== undefined) {
    const participants = participantsOf(param);
    if (!participants) {
      return (
        <div class="page">
          <PageHeader title="Messages" />
          <EmptyState title="Nobody to write to" tone="error">
            The address does not name people by npub.
          </EmptyState>
        </div>
      );
    }
    return (
      <div class="page">
        <Thread key={roomKey(participants)} participants={participants} />
      </div>
    );
  }
  return (
    <div class="page">
      <PageHeader
        title="Messages"
        subtitle="Private and end-to-end encrypted (NIP-17)"
      />
      <List />
    </div>
  );
}
