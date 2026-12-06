/**
 * Private messages in Settings: whether this node keeps the signed-in
 * person's private messages, how full their mailbox is, and their list of
 * relays for private messages (NIP-17, kind 10050), with a button that adds
 * this node's relay to it. Senders look that list up to know where to deliver.
 * Contract: `docs/MESSAGES.md`, "In the web client".
 *
 * @module
 */
import { Mail } from "lucide-preact";
import { useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import { getMailbox } from "../lib/api.ts";
import {
  loadPrefs,
  type MessagePrefs,
  setMessagePrefs,
} from "../lib/messages.ts";
import { formatCount } from "../lib/format.ts";
import { useAsync } from "../lib/hooks.ts";
import { status } from "../lib/node.ts";
import {
  MESSAGE_RELAYS_KIND,
  messageRelaysOf,
} from "../lib/private_messages.ts";
import { fetchEvents, publish } from "../lib/relay.ts";
import { normalizeRelayUrl } from "../lib/relay_list.ts";
import { signEvent } from "../lib/session.ts";
import { Button } from "./Button.tsx";
import { Skeleton } from "./Spinner.tsx";
import { toast } from "./Toast.tsx";

/** Props of {@link MessageSettings}. */
export interface MessageSettingsProps {
  /** Hex public key of the signed-in person. */
  pubkey: string;
}

async function loadMessageRelays(pubkey: string) {
  const lists = await fetchEvents([
    { kinds: [MESSAGE_RELAYS_KIND], authors: [pubkey], limit: 1 },
  ]);
  return lists.sort((a, b) => b.created_at - a.created_at)[0];
}

function megabytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The "Private messages" card. */
export function MessageSettings({ pubkey }: MessageSettingsProps) {
  const mailbox = useAsync(() => getMailbox(), [pubkey]);
  const list = useAsync(() => loadMessageRelays(pubkey), [pubkey]);
  const [saving, setSaving] = useState(false);
  const own = status.value?.relayUrl;
  const relays = messageRelaysOf(list.data);
  const listed = own !== undefined &&
    relays.some((r) => normalizeRelayUrl(r) === normalizeRelayUrl(own));

  const addNode = async () => {
    if (!own) return;
    setSaving(true);
    try {
      const event = await signEvent({
        kind: MESSAGE_RELAYS_KIND,
        created_at: Math.floor(Date.now() / 1000),
        // This node first: senders try the relays in order.
        tags: [own, ...relays.filter((r) => r !== own)].map((r) => [
          "relay",
          r,
        ]),
        content: "",
      });
      await publish(event);
      toast(
        "People can now send you private messages at this node.",
        "success",
      );
      list.reload();
    } catch (error) {
      toast(explainRefusal(error), "error");
    } finally {
      setSaving(false);
    }
  };

  let body;
  if (mailbox.loading && !mailbox.data && !mailbox.error) {
    body = <Skeleton count={2} />;
  } else if (mailbox.error || !mailbox.data) {
    body = (
      <p class="form-error" role="alert">
        {mailbox.error?.message ?? "The mailbox could not be read."}
      </p>
    );
  } else if (!mailbox.data.mailbox) {
    body = (
      <p class="muted">
        This node keeps private messages only for its owner and the members of
        its community. Use a relay that keeps yours, and name it in your list of
        relays for private messages with another client.
      </p>
    );
  } else {
    const info = mailbox.data;
    body = (
      <>
        <p>
          This node keeps your private messages, encrypted so that only you can
          read them. Your mailbox holds {formatCount(info.messages)}{" "}
          {info.messages === 1 ? "message" : "messages"}{" "}
          ({megabytes(info.bytes)} of {megabytes(info.maxBytes)}).
        </p>
        <div class="message-relays">
          {list.loading && !list.data ? <Skeleton count={1} /> : (
            <>
              <p class="muted">
                {relays.length === 0
                  ? "You have not published a list of relays for private messages, so people's apps do not know where to send them."
                  : "Your list of relays for private messages, where other apps send them:"}
              </p>
              {relays.length > 0 && (
                <ul>
                  {relays.map((r) => <li key={r}>{r}</li>)}
                </ul>
              )}
            </>
          )}
          {own && !listed && !list.loading && !list.error && (
            <div>
              <Button
                variant="primary"
                icon={<Mail size={16} />}
                loading={saving}
                onClick={addNode}
              >
                Receive messages at this node
              </Button>
            </div>
          )}
          {list.error && (
            <p class="form-error" role="alert">{list.error.message}</p>
          )}
        </div>
        {relays.length > (listed ? 1 : 0) && (
          <OtherRelayChoices pubkey={pubkey} />
        )}
      </>
    );
  }

  return (
    <section class="card settings-card" aria-labelledby="settings-messages">
      <h2 id="settings-messages" class="settings-card__title">
        Private messages
      </h2>
      {body}
    </section>
  );
}

/**
 * What to do about the other relays of the list: check them each time
 * Messages opens (off by default; Messages also has a button to check them
 * now), and keep what is found there in this node's mailbox (on by default).
 */
function OtherRelayChoices({ pubkey }: { pubkey: string }) {
  const [prefs, setPrefs] = useState<MessagePrefs>(() => loadPrefs(pubkey));
  const change = (patch: Partial<MessagePrefs>) => {
    setMessagePrefs(patch);
    setPrefs({ ...prefs, ...patch });
  };
  return (
    <fieldset class="message-choices">
      <legend class="settings-section__title">Your other relays</legend>
      <p class="muted">
        Other people's apps may deliver messages to the other relays in your
        list. Messages can check them for you; these choices are kept in this
        browser.
      </p>
      <label class="settings-toggle">
        <input
          type="checkbox"
          checked={prefs.checkOnOpen}
          onChange={(e) =>
            change({ checkOnOpen: (e.target as HTMLInputElement).checked })}
        />
        <span>
          <strong>Check them whenever I open Messages</strong>
          <small class="muted">
            Off: check only when you choose "Check my other relays" in Messages.
            Each relay may ask you to sign in to it.
          </small>
        </span>
      </label>
      <label class="settings-toggle">
        <input
          type="checkbox"
          checked={prefs.keepAtNode}
          onChange={(e) =>
            change({ keepAtNode: (e.target as HTMLInputElement).checked })}
        />
        <span>
          <strong>Keep the messages found there at this node</strong>
          <small class="muted">
            They are put into your mailbox here, still encrypted, so that this
            node has all your messages and your other devices see them.
          </small>
        </span>
      </label>
    </fieldset>
  );
}
