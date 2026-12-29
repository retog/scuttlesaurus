# Private messages

**Status: version 0.4, implemented.** This document is the specification of
private messages in Scuttlesaurus: what the node keeps, serves and sends on,
what the web client and the element library do, and the limits. The words MUST,
SHOULD and MAY are used as in RFC 2119.

A private message is a NIP-17 chat message: an unsigned event (kind 14), sealed
by its author (kind 13) and gift wrapped (kind 1059, NIP-59) once for every
recipient, with NIP-44 v2 encryption. A gift wrap is signed by a key made for it
alone and carries a time up to two days in the past; it shows its recipient and
nothing else. A person names the relays where they read private messages in a
kind 10050 list.

What Scuttlesaurus adds:

- **A mailbox** for the node's owner and the members of its community: the node
  keeps gift wraps addressed to them and serves each one to its recipient only,
  authenticated with NIP-42.
- **Sending on**: a gift wrap a member leaves for somebody without a mailbox
  here goes on to that person's relays for private messages.
- **Messages in the web client** (section 5): conversations, reading and
  writing, the person's other relays, and the list of relays for private
  messages in Settings.
- **`<ss-message>`**: an element that sends a form on a served website as a
  private message to one or more people.

## 1. Terms

- **Gift wrap**: a kind 1059 event with exactly one `p` tag, the recipient.
- **Member**: the node's owner, its moderators and the members of its community
  ([SITES.md, 2.10](SITES.md#210-roles)). Without a community, the owner is the
  only member.
- **Mailbox**: the gift wraps the node keeps for one member.
- **Stranger**: a connection not authenticated as a member, and the gift wraps
  it leaves.
- **Local recipient**: a member, whose gift wraps the node keeps.
- **Authenticated pubkeys** of a connection: those it proved with NIP-42 on this
  connection.

## 2. The mailbox

**Kept apart from the graph.** The graph is public (`/sparql`) and insert-only,
so gift wraps MUST NOT enter it. The event store refuses kinds 13, 14, 15 and
1059 (`blocked: private messages are never kept in the public graph`). Gift
wraps are kept in `<dataDir>/mailbox.jsonl`, one JSON line per gift wrap
(`{"wrap": …, "at": …}`), per erasure (`{"erase": [ids], "at": …}`) or per
eviction (`{"evict": [ids], "at": …}`). The file is rewritten at start when
anything was dropped, and at run time when the dead bytes exceed both 1 MiB and
the live bytes.

**What is kept.** A gift wrap is accepted when:

- its kind is 1059, its signature is valid and it has exactly one `p` tag with a
  hex pubkey;
- it is at most 64 KiB (serialized);
- it has not expired (NIP-40 `expiration`; an expired one is also dropped);
- it fits the recipient's mailbox, below.

**How full a mailbox may be.** A mailbox holds at most 10 000 gift wraps and 32
MiB. Of these, gift wraps from strangers have a share of their own: at most 1
000 and 4 MiB. When a stranger's gift wrap does not fit their share, the oldest
gift wraps from strangers are dropped to make room. When a gift wrap does not
fit the mailbox, the oldest from strangers make room too, so that strangers can
never keep members' messages out. Only when the mailbox holds members' gift
wraps alone does a full mailbox refuse
(`blocked: the recipient's mailbox on this
node is full`). Whether a gift wrap
came from a stranger is kept with it (`"stranger": true` in its line), and the
gift wraps dropped are written as an eviction.

A gift wrap kept already answers `OK true` with `duplicate:`.

**Erasing.** The recipient erases gift wraps from their mailbox with the API
(section 4). Nothing else removes them, apart from expiry and strangers' gift
wraps making room as above. The node remembers the ids of erased gift wraps (the
latest 100 000, also across restarts, as an `erase` line at the top of the file
when it is rewritten): the same gift wrap, left again (by its sender, or by a
client that found it on another relay), answers `duplicate:` and is not kept.
Strangers' gift wraps dropped to make room are written as `{"evict": [ids], …}`
and not remembered: they may come again.

**Former members.** The mailbox of somebody who is no longer a member stays as
it is: they can still read and erase it, and it takes no new gift wraps from
strangers (they are no longer a local recipient). The owner removes it by
editing `mailbox.jsonl` while the node is stopped.

## 3. The relay

The relay speaks NIP-42. The challenge is sent when it is needed, right before
the `CLOSED` or `OK false` that says `auth-required:`, `pow:` or `rate-limited:`
(an authenticated member needs neither), and it stays the same for the
connection. An `AUTH` event (kind 22242) is accepted when it is validly signed,
its `challenge` tag is the connection's challenge, its `created_at` is within
ten minutes of now, and the host of its `relay` tag is the host of the node's
public URL (`PUBLIC_URL`). Its pubkey is then authenticated on this connection.

Without a public URL the relay does not know its own address: the host the
client connected to comes from the client (its `Host` header), so a relay that
passes a challenge on to its own users could name itself in it. The relay then
trusts the host only on the loopback interface: a loopback name (`localhost`,
`127.0.0.1`, `[::1]`) from a client that connects from loopback itself
(development), and refuses every other `AUTH` with `restricted: …`.

### Receiving a gift wrap (`EVENT`, kind 1059)

With messages on (`messages.enabled`):

| Recipient                   | Sender's connection           | Answer                                                                             |
| --------------------------- | ----------------------------- | ---------------------------------------------------------------------------------- |
| Local                       | Not authenticated as a member | Proof of work and rate checked, then kept: `OK true` or the refusal of the mailbox |
| Local                       | Authenticated as a member     | Kept, without proof of work or rate                                                |
| Not local                   | Not authenticated as a member | `auth-required:`; nothing is kept or sent                                          |
| Not local                   | Authenticated as a member     | Sent on to the recipient's relays (below); `OK` says whether one of them took it   |
| (none, or several `p` tags) | Any                           | `invalid:`                                                                         |

- **Proof of work** (NIP-13): with `messages.powBits` above 0, a gift wrap from
  a sender who is not an authenticated member MUST have that many leading zero
  bits and commit to at least that target in its `nonce` tag; otherwise
  `pow: …`. The default is 16 (about a second per gift wrap in a browser).
- **Rate**: per client address, a burst of 20 gift wraps and then one every six
  seconds (`rate-limited: …`). Authenticated members are not counted.
- **Sending on**: the node looks up the recipient's kind 10050 list, in its
  store first and else on its bootstrap relays, and publishes the gift wrap to
  up to eight of the relays listed. It needs replication on
  (`blocked: this node does not send private messages to other relays`) and a
  list (`blocked: … kind 10050`). The answer is `OK true` when at least one
  relay accepted it, else `error: …` with the reasons.
  - **Rate per member**: a burst of 60 gift wraps sent on, then one every ten
    seconds, counted per authenticated member (`rate-limited: …`).
  - **Once per gift wrap**: a gift wrap that went out is not sent again for ten
    minutes; a resend gets the earlier answer and does not count against the
    rate. One that no relay accepted is tried again when resent.
  - **Public relays only**: unless `replication.allowPrivateRelays`, a relay is
    used only when its host is a public address or a name that resolves (DNS A
    and AAAA) to public addresses only, so that a list cannot point the node at
    its own network.

With messages off, a gift wrap is treated like any other event, and the store
refuses it.

### Serving gift wraps (`REQ`, `COUNT`)

A filter whose `kinds` include 1059 is answered from the mailbox, and only when
it has a `#p` and every pubkey in it is authenticated on the connection;
otherwise the subscription is closed with `auth-required: …` (after the
challenge). The other kinds of such a filter are answered from the store as
usual. Filters without `kinds` never reach the mailbox. A live subscription gets
new gift wraps for its authenticated recipients as they arrive, and no others.

NIP-11 lists 17, 42 and 59 among `supported_nips` while messages are on.

## 4. API

Both requests are signed with NIP-98 by the caller; the second carries the
`payload` tag.

| Method and path             | Body      | Answer                                                                                                                                                                                                                     |
| --------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/messages/mailbox` |           | `{ mailbox, messages, bytes, maxMessages, maxBytes, strangerMessages, strangerBytes, maxStrangerMessages, maxStrangerBytes }`: whether the caller has a mailbox on this node, and its use (expired gift wraps not counted) |
| `POST /api/messages/erase`  | `{ ids }` | `{ erased }`: erases the caller's gift wraps with these ids (at most 500 hex ids); ids of other people's gift wraps are ignored                                                                                            |

`GET /api/status` has `messages: { enabled, powBits }`. The node's settings
(`GET`/`PUT /api/config`) have `messages.enabled` and `messages.powBits`; the
environment variables are `MESSAGES` (`on`/`off`) and `MESSAGE_POW_BITS` (0 to
32).

## 5. In the web client

**Messages** (`/messages`, in the navigation once signed in) lists the
conversations, newest first; `/messages/<npub>,<npub>…` is the conversation with
those people. A conversation is the set of participants of a message (its author
and its `p` tags) besides the viewer, as NIP-17 defines chat rooms; a message to
oneself is its own conversation. The `subject` of the latest message that has
one titles the conversation. People outside the node's social graph are marked
"outside your network": the node knows nothing about them.

- **Opening the inbox.** The inbox is opened when the person first visits
  Messages, not before: every gift wrap needs two decryptions, which a signer
  app may show one by one. The client subscribes to
  `{"kinds":[1059],
  "#p":[me]}` on the node's relay, authenticates when the
  relay asks, opens three gift wraps at a time, and keeps listening. A message
  whose seal is not validly signed, or whose author is not the seal's signer, is
  not shown; the count of gift wraps that could not be opened is. Opened, the
  note lists each such gift wrap: its id, its date, the step that failed (the
  gift wrap or the message inside could not be decrypted, the seal or the
  message is invalid) and the reason the opener or the signer gave. A gift wrap
  that failed for a lasting reason is remembered in the browser's storage (its
  id, step and reason only, per identity, the newest 1,000) and not given to the
  signer again on later visits; one whose signer app did not answer, could not
  be reached or was cancelled is not remembered. **Try again** forgets what is
  remembered and opens all of them afresh.
- **Kept in memory only.** Opened messages are never written to the browser's
  storage. What was read last, per conversation, is (a time stamp, in
  `localStorage`, per identity). Signing out or changing identity forgets the
  messages, and the connection to the node's relay is opened afresh, so that it
  is authenticated as one identity only.
- **Sending.** A message is sealed with the session's identity and wrapped for
  every participant and, as a copy for the viewer's other devices, for the
  viewer. Every gift wrap goes to the node's relay, which keeps those for its
  members and sends the others on (section 3); the client authenticates when
  asked, for the relay URL the node's status names. A sender who is not a member
  mines every gift wrap to the node's proof of work. A message that reached
  nobody is shown as failed, with the reasons, and can be dismissed.
- **Erasing a conversation** erases its gift wraps from the viewer's mailbox
  (`POST /api/messages/erase`). Copies at the other participants are theirs.
- **Times.** A message dated after now is shown at now, so that it cannot stay
  at the top of the list.
- **Signers.** Encryption needs NIP-44: a browser extension that offers `nip44`,
  a signer app (the client asks it for `nip44_encrypt` and `nip44_decrypt`), or
  a local key. With an extension that does not offer it, Messages says so.
- **Settings** show whether the node keeps the person's messages, how full the
  mailbox is, and their kind 10050 list, with a button that puts the node's
  relay first in it ("Receive messages at this node"), keeping the others.
- **Profiles** have a "Message" button for signed-in viewers.

### Other relays

Other people's apps deliver to every relay of the recipient's kind 10050 list,
not only to the node. The node cannot read those relays (it holds no key to
authenticate with), but the browser can, as the person. So the client checks
them now and then, and the node ends up with everything:

- **Which relays.** The relays of the person's kind 10050 list as the node has
  it, other than the node's own, at most eight.
- **When.** When the person chooses "Check my other relays" in Messages (shown
  while the list names other relays), and, if they chose "Check them whenever I
  open Messages" in Settings, once each time the inbox opens. That choice is off
  by default: the check is needed only now and then, and every relay may ask the
  signer for an authentication.
- **How.** One short connection per relay: `REQ` for
  `{"kinds":[1059], "#p":[me]}`, an authentication (NIP-42) when the relay
  closes it with `auth-required:`, then once more, until `EOSE`. A later check
  asks with `since` three days before the last complete one, since gift wraps
  are dated up to two days back. Gift wraps that are not validly signed or not
  addressed to the person are dropped. New ones are opened like those of the
  mailbox.
- **Keeping them at the node.** With "Keep the messages found there at this
  node" (Settings, on by default), every gift wrap found that the mailbox lacks
  is published to the node's relay on the connection the inbox authenticated, so
  the node keeps it like any other (no proof of work or rate for a member). It
  is the same signed event; nothing is decrypted for this. Afterwards the node
  has all the person's messages, for this browser and their other devices.
- **What it says.** How many new messages were found, how many are now kept at
  the node, and the relays that could not be read, with the reason.
- **Erasing.** Gift wraps of an erased conversation are remembered in this
  browser (the last 5000) and at the node (section 2), so that a check does not
  bring them back. The other relays keep their copies: a gift wrap is signed by
  a throwaway key, so its recipient cannot ask for its deletion (NIP-09).
- The choices and the time of the last check of each relay are kept in this
  browser's `localStorage`, per identity.

## 6. The element: `<ss-message>`

A form on a served website, sent as a private message. It is part of the element
library ([SITES.md](SITES.md), 2.19) and needs a node.

```html
<ss-message to="npub1… npub1…" subject="Contact form" anonymous>
  <form>
    <label>Name <input name="name"></label>
    <label>E-mail <input name="email" type="email"></label>
    <label>Message <textarea name="message" required></textarea></label>
    <button>Send</button>
  </form>
  <p data-ss-part="status"></p>
</ss-message>
```

**Attributes.**

- `to`: the recipients, npubs or hex pubkeys separated by spaces or commas. The
  default is the node's owner.
- `subject`: the subject of the message (NIP-17 `subject` tag).
- `anonymous`: visitors who are not signed in may send with a key made for this
  one message, held in memory and forgotten. Their message cannot be answered,
  and the recipient sees an unknown sender.
- `node`: as for every element.

**Parts.** The first `<form>` inside the element (without element children, the
default markup is a form with a `message` text area and a send button);
`status`; `sign-in`.

**States.**

| State       | When                                                                        |
| ----------- | --------------------------------------------------------------------------- |
| `inactive`  | No node, messages off or not offered by the node, or no recipient; `hidden` |
| `anonymous` | No viewer, no `anonymous` attribute: `sign-in` is shown                     |
| `ready`     | The form can be sent                                                        |
| `sending`   | Encrypting, doing the proof of work and sending; the controls are disabled  |
| `sent`      | Every recipient's gift wrap was taken; the form is reset                    |
| `failed`    | Some or all were refused; `status` says why, the form keeps its values      |
| `error`     | `to` names something that is not a public key                               |

Writing in the form again after `sent` or `failed` returns to `ready`.

**The message.** Every named field becomes a line `Label: value`, in document
order: the label is the text of the field's `<label>`, else its `aria-label`,
else its name. Buttons, file fields, password fields, hidden fields (the site's,
such as CSRF tokens), empty fields and boxes that are not checked are left out.
A form with one field sends its value alone. The message carries a `subject` tag
and an `r` tag with the page's URL (without query and fragment), inside the
encryption. It is at most 16 000 characters.

**Sending.** The sender is the viewer if they are signed in (a viewer whose
signer cannot encrypt is told so, not sent with a one-time key), else, with
`anonymous`, a one-time key, else the element opens the sign-in dialog. There is
one gift wrap per recipient and no copy for the sender. Every gift wrap is mined
to `messages.powBits` of the node's status and sent to the node's relay over a
connection of its own. If the relay answers `auth-required:` and the sender is
the viewer, the element authenticates once and sends the refused gift wraps
again. After success the element dispatches a bubbling `ss-message` event with
`detail: { recipients, anonymous }`.

## 7. Security and privacy

- **What the node sees.** For every gift wrap: its recipient, its size, when it
  arrived and from which address. Not the sender, not the content, not the real
  time of the message. A node that sends gift wraps on sees the same for those,
  and which member sent them on.
- **What other readers see.** Nothing: gift wraps are not in the graph, not in
  `/sparql`, not served to anybody but their authenticated recipient, and a
  `COUNT` on them needs the same authentication.
- **Spam.** Anybody may leave a gift wrap for a member, as anybody may send an
  e-mail. Proof of work and the rate per address make it costly, and strangers
  fill only their share of a mailbox, whose oldest make room: a flood pushes out
  other strangers' messages, never members'. The node cannot filter by sender,
  since it does not know the sender.
- **Checking other relays** connects the browser to the relays of the person's
  own list and authenticates there as them: those relays learn the browser's
  address and that this person reads their messages, which they could know from
  the list already. Nothing is checked without the person asking or choosing so.
- **The sender is proven.** The client shows a message only when the seal is
  validly signed and the message claims the seal's author.
- **What stays in the browser and at the node.** The browser keeps, per
  identity, when each conversation was last read and the ids of erased gift
  wraps; the node keeps the ids of erased gift wraps. Ids reveal nothing of the
  content, but whoever reads the browser's storage or the data directory learns
  that this person had these gift wraps and when they last read a conversation.
- **Anonymous keys.** The one-time keys of `<ss-message anonymous>` are made in
  the page and never stored, on-site or off-site
  ([SITES.md, 2.17](SITES.md#217-security)).
- **Times.** Seals and gift wraps carry a random time within the last two days
  (NIP-59); the message itself carries the real one.

## 8. Limits

- The node does not fetch gift wraps from other relays itself: it holds no key
  to authenticate with. The web client does, when asked or when Messages opens
  (see "Other relays"), and only for people with a mailbox at the node.
- Only kind 14 is shown; kind 15 (files) is listed as not supported.
- No read receipts, typing notices or reactions to messages.
- The web client does not publish a kind 10050 list for people without a mailbox
  at the node, and does not send to people without one there unless the sender
  is a member (the node then sends on).
- The mailbox is not backed up apart from the data directory.
