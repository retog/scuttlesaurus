# Private messages

**Status: version 0.3, implemented in part.** This document is the specification
of private messages in Scuttlesaurus: what the node keeps and serves, what the
element library does, and the limits. Reading and writing in the web client, and
sending gift wraps on to other relays, are planned (section 5). The words MUST,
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
- **Messages in the web client** (planned, section 5): conversations, reading
  and writing, and the list of relays for private messages in Settings.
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
(`{"wrap": …, "at": …}`) or per erasure (`{"erase": [ids], "at": …}`). The file
is rewritten at start when anything was dropped, and at run time when the dead
bytes exceed both 1 MiB and the live bytes.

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
gift wraps dropped are written as an erasure.

A gift wrap kept already answers `OK true` with `duplicate:`.

**Erasing.** The recipient erases gift wraps from their mailbox with the API
(section 4). Nothing else removes them, apart from expiry and strangers' gift
wraps making room as above. The node keeps no list of erased ids: the same gift
wrap, left again, is kept again.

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
| Not local                   | Authenticated as a member     | `blocked: this node does not send private messages to other relays`                |
| (none, or several `p` tags) | Any                           | `invalid:`                                                                         |

- **Proof of work** (NIP-13): with `messages.powBits` above 0, a gift wrap from
  a sender who is not an authenticated member MUST have that many leading zero
  bits and commit to at least that target in its `nonce` tag; otherwise
  `pow: …`. The default is 16 (about a second per gift wrap in a browser).
- **Rate**: per client address, a burst of 20 gift wraps and then one every six
  seconds (`rate-limited: …`). Authenticated members are not counted.
- **Sending on** to the recipient's kind 10050 relays is planned (section 5).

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

## 5. Planned

Not part of this version, and specified when they are implemented:

- **Messages in the web client**: conversations, reading (the inbox opened on
  the node's relay with NIP-42), writing, erasing, and in Settings the use of
  the mailbox and the person's kind 10050 list.
- **Sending on**: a gift wrap from an authenticated member for somebody without
  a mailbox here, sent to that person's kind 10050 relays, with a rate per
  member.
- **Other relays**: the browser reading the person's other 10050 relays and
  leaving what it finds in their mailbox here.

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
  time of the message.
- **What other readers see.** Nothing: gift wraps are not in the graph, not in
  `/sparql`, not served to anybody but their authenticated recipient, and a
  `COUNT` on them needs the same authentication.
- **Spam.** Anybody may leave a gift wrap for a member, as anybody may send an
  e-mail. Proof of work and the rate per address make it costly, and strangers
  fill only their share of a mailbox, whose oldest make room: a flood pushes out
  other strangers' messages, never members'. The node cannot filter by sender,
  since it does not know the sender.
- **Anonymous keys.** The one-time keys of `<ss-message anonymous>` are made in
  the page and never stored, on-site or off-site
  ([SITES.md, 2.17](SITES.md#217-security)).
- **Times.** Seals and gift wraps carry a random time within the last two days
  (NIP-59); the message itself carries the real one.

## 8. Limits

- The node does not fetch gift wraps from other relays: it holds no key to
  authenticate with.
- The node keeps gift wraps only for its members, and sends none on (section 5).
- The mailbox is not backed up apart from the data directory.
