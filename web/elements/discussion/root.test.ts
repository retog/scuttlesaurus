/// <reference lib="deno.ns" />
import { assertEquals, assertRejects } from "@std/assert";
import { toNaddr, toNevent, toNote } from "../../src/lib/nostr.ts";
import {
  commentTags,
  isCommentOf,
  normalizePageUrl,
  pageRootUrl,
  parentOf,
  parseRootAttribute,
  relayHint,
  resolveRoot,
  type Root,
  RootError,
  rootFilter,
  rootKey,
} from "./root.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const ID = "1".repeat(64);
const PARENT = "2".repeat(64);

Deno.test("page URL: normalized as 2.9 says, nothing else changed", () => {
  assertEquals(
    normalizePageUrl("HTTPS://Your.Host:443/Beans/?x=1#top"),
    "https://your.host/Beans/?x=1",
  );
  assertEquals(normalizePageUrl("http://h.example:80"), "http://h.example/");
  assertEquals(
    normalizePageUrl("http://h.example:8080/a"),
    "http://h.example:8080/a",
  );
  assertEquals(
    normalizePageUrl("https://h.example/beans"),
    "https://h.example/beans",
  );
  assertEquals(normalizePageUrl("ftp://h.example/"), undefined);
  assertEquals(normalizePageUrl("not a url"), undefined);
});

Deno.test("page URL: attribute, else canonical (resolved), else location without query", () => {
  const location = "https://h.example/beans/?utm=x#c";
  assertEquals(
    pageRootUrl("https://Other.example/x#y", "/canonical", location),
    "https://other.example/x",
  );
  assertEquals(
    pageRootUrl(null, "../garden/", location),
    "https://h.example/garden/",
  );
  assertEquals(pageRootUrl(null, null, location), "https://h.example/beans/");
  assertEquals(pageRootUrl("page", null, location), "https://h.example/beans/");
});

Deno.test("page URL: path and query are kept as written (2.9: nothing else is changed)", () => {
  // Dot segments, percent-encoding and characters the URL parser would
  // encode stay as they are.
  assertEquals(
    normalizePageUrl("HTTPS://H.Example:443/a/./b/../c%7e/ä x?q=ä x#f"),
    "https://h.example/a/./b/../c%7e/ä x?q=ä x",
  );
  assertEquals(
    normalizePageUrl("http://h.example:80?x=1"),
    "http://h.example/?x=1",
  );
  assertEquals(normalizePageUrl("http://h.example:/a"), "http://h.example/a");
  assertEquals(
    normalizePageUrl("https://h.example:80/"),
    "https://h.example:80/",
  );
  assertEquals(normalizePageUrl("https://[::1]:443/A"), "https://[::1]/A");
  assertEquals(normalizePageUrl("https://user@h.example/"), undefined);
  assertEquals(normalizePageUrl("https:///a"), undefined);
  assertEquals(normalizePageUrl("https://h ex/"), undefined);
  assertEquals(normalizePageUrl("https://h.example:x/"), undefined);
  // Host and port the URL parser refuses, or reads otherwise.
  assertEquals(normalizePageUrl("https://h.example:99999/"), undefined);
  assertEquals(normalizePageUrl("https://h.example\\evil/"), undefined);
  // The location loses its query, and nothing else.
  assertEquals(
    pageRootUrl(null, null, "https://h.example/a/../b%7e/?utm=x#c"),
    "https://h.example/a/../b%7e/",
  );
  // An absolute canonical link is taken as written.
  assertEquals(
    pageRootUrl(null, "https://h.example/x/./y", "https://h.example/"),
    "https://h.example/x/./y",
  );
});

Deno.test("page URL: the host is written in lower case and in Unicode", () => {
  // What `location` gives (punycode) and a Unicode host in upper case are
  // the same root.
  assertEquals(
    normalizePageUrl("https://xn--bcher-kva.example/p"),
    "https://bücher.example/p",
  );
  assertEquals(
    normalizePageUrl("https://BÜCHER.example/p"),
    "https://bücher.example/p",
  );
  assertEquals(
    pageRootUrl(null, null, new URL("https://BÜCHER.example/p?q=1").href),
    "https://bücher.example/p",
  );
  assertEquals(
    pageRootUrl(null, null, "https://xn--bcher-kva.example/p"),
    normalizePageUrl("https://BÜCHER.example/p"),
  );
  // Several labels, upper-case digits, a port.
  assertEquals(
    normalizePageUrl(
      "https://XN--Bcher-KVA.xn--ihqwcrb4cv8a8dqg056pqjye:8080/P",
    ),
    "https://bücher.他们为什么不说中文:8080/P",
  );
  // A label that does not decode makes the URL unusable.
  assertEquals(normalizePageUrl("https://xn--bcher-k_a.example/p"), undefined);
  assertEquals(normalizePageUrl("https://xn--b.example/p"), undefined);
  assertEquals(normalizePageUrl("https://h.xn--zzzzzzzzzzz/p"), undefined);
  assertEquals(
    pageRootUrl("https://xn--b.example/", null, "https://h.example/a"),
    "https://h.example/a",
  );
  // A percent-encoded host is decoded.
  assertEquals(
    normalizePageUrl("https://ex%61mple.com/p"),
    "https://example.com/p",
  );
  assertEquals(
    normalizePageUrl("HTTPS://EX%41MPLE.com:443/P%61"),
    "https://example.com/P%61",
  );
  // An IPv4 address in another notation is written as the parser writes it.
  assertEquals(normalizePageUrl("http://0x7f.1/a"), "http://127.0.0.1/a");
});

Deno.test("page URL: a value with a control character is refused", () => {
  assertEquals(normalizePageUrl("https://h.ex\tample/p"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a\tb"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a\nb"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a\rb"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a?q=\x00"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a\x7f"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a\x85"), undefined);
  assertEquals(normalizePageUrl("https://h.example/a?q=\x9f"), undefined);
  assertEquals(parseRootAttribute("https://h.example/a\nb"), undefined);
  // Whitespace around the value is not part of it.
  assertEquals(
    normalizePageUrl("\n  https://h.example/a\t\n"),
    "https://h.example/a",
  );
});

Deno.test("page URL: a relative canonical link is resolved against the document base", () => {
  assertEquals(
    pageRootUrl(
      null,
      "garden/",
      "https://h.example/beans/page?x=1",
      "https://cdn.example/site/",
    ),
    "https://cdn.example/site/garden/",
  );
  // Without a base, the location is the base.
  assertEquals(
    pageRootUrl(null, "garden/", "https://h.example/beans/page?x=1"),
    "https://h.example/beans/garden/",
  );
});

Deno.test("root attribute: page, URL, community, note, nevent, naddr", () => {
  assertEquals(parseRootAttribute(null), { type: "page" });
  assertEquals(parseRootAttribute("page"), { type: "page" });
  assertEquals(parseRootAttribute("https://H.example/a#b"), {
    type: "page",
    url: "https://h.example/a",
  });
  assertEquals(parseRootAttribute("community"), { type: "community" });
  assertEquals(parseRootAttribute(toNote(ID)), {
    type: "event",
    id: ID,
    relays: [],
  });
  assertEquals(
    parseRootAttribute(
      toNevent(ID, { author: A, kind: 1, relays: ["wss://r.example/"] }),
    ),
    { type: "event", id: ID, kind: 1, author: A, relays: ["wss://r.example/"] },
  );
  assertEquals(parseRootAttribute(toNaddr(30023, A, "beans")), {
    type: "address",
    kind: 30023,
    pubkey: A,
    identifier: "beans",
  });
  assertEquals(parseRootAttribute("nonsense"), undefined);
});

const noLookup = {
  node: null,
  location: "https://h.example/beans/",
  home: [],
  findEvent: () => Promise.resolve(undefined),
};

Deno.test("resolveRoot: event roots learn kind and author from nevent, hints or home relays", async () => {
  assertEquals(
    await resolveRoot(toNevent(ID, { author: A, kind: 30023 }), noLookup),
    { type: "event", id: ID, kind: 30023, author: A },
  );
  const asked: string[][] = [];
  const root = await resolveRoot(
    toNevent(ID, { relays: ["wss://Hint.example"] }),
    {
      ...noLookup,
      home: ["wss://home.example/"],
      findEvent: (id, relays) => {
        asked.push([...relays]);
        return Promise.resolve({
          id,
          pubkey: B,
          kind: 1,
          created_at: 1,
          tags: [],
          content: "",
          sig: "",
        });
      },
    },
  );
  assertEquals(root, { type: "event", id: ID, kind: 1, author: B });
  // The home relays answered, so the hint was never contacted (2.12).
  assertEquals(asked, [["wss://home.example/"]]);

  // A hint is asked only when the home relays do not have the event.
  const second: string[][] = [];
  const hinted = await resolveRoot(
    toNevent(ID, { relays: ["wss://hint.example"] }),
    {
      ...noLookup,
      home: ["wss://home.example/"],
      findEvent: (id, relays) => {
        second.push([...relays]);
        return Promise.resolve(
          relays.includes("wss://hint.example/")
            ? {
              id,
              pubkey: B,
              kind: 1,
              created_at: 1,
              tags: [],
              content: "",
              sig: "",
            }
            : undefined,
        );
      },
    },
  );
  assertEquals(hinted, { type: "event", id: ID, kind: 1, author: B });
  assertEquals(second, [["wss://home.example/"], ["wss://hint.example/"]]);
  await assertRejects(() => resolveRoot(toNote(ID), noLookup), RootError);
  await assertRejects(() => resolveRoot("community", noLookup), RootError);
});

Deno.test("resolveRoot: relays with a scheme the page cannot use are not asked", async () => {
  const asked: string[][] = [];
  const findEvent = (_id: string, relays: readonly string[]) => {
    asked.push([...relays]);
    return Promise.resolve(undefined);
  };
  // On an HTTPS page, `ws:` home relays and hints are left out.
  await assertRejects(
    () =>
      resolveRoot(
        toNevent(ID, { relays: ["ws://hint.example", "wss://hint.example"] }),
        {
          ...noLookup,
          protocol: "https:",
          home: ["ws://home.example/", "wss://home.example/"],
          findEvent,
        },
      ),
    RootError,
  );
  assertEquals(asked, [["wss://home.example/"], ["wss://hint.example/"]]);
  // Only a `ws:` hint on an HTTPS page: nothing to ask.
  asked.length = 0;
  await assertRejects(
    () =>
      resolveRoot(toNevent(ID, { relays: ["ws://hint.example"] }), {
        ...noLookup,
        protocol: "https:",
        findEvent,
      }),
    RootError,
    "needs a relay hint",
  );
  assertEquals(asked, []);
  // On an HTTP page `ws:` is fine.
  await assertRejects(
    () =>
      resolveRoot(toNevent(ID, { relays: ["ws://hint.example"] }), {
        ...noLookup,
        protocol: "http:",
        findEvent,
      }),
    RootError,
  );
  assertEquals(asked, [["ws://hint.example/"]]);
});

const page: Root = { type: "page", url: "https://h.example/beans/" };
const event: Root = { type: "event", id: ID, kind: 1, author: A };
const community: Root = {
  type: "address",
  address: `34550:${A}:garden`,
  kind: 34550,
  pubkey: A,
  community: true,
};

Deno.test("comment tags: top-level for each kind of root", () => {
  assertEquals(commentTags(page, "wss://r/"), [
    ["I", "https://h.example/beans/"],
    ["K", "web"],
    ["i", "https://h.example/beans/"],
    ["k", "web"],
  ]);
  assertEquals(commentTags(event, "wss://r/"), [
    ["E", ID, "wss://r/", A],
    ["K", "1"],
    ["P", A],
    ["e", ID, "wss://r/", A],
    ["k", "1"],
    ["p", A],
  ]);
  // The complete community post of 2.9.
  assertEquals(commentTags(community, "wss://your.host/"), [
    ["A", `34550:${A}:garden`, "wss://your.host/"],
    ["K", "34550"],
    ["P", A],
    ["a", `34550:${A}:garden`, "wss://your.host/"],
    ["k", "34550"],
    ["p", A],
  ]);
});

Deno.test("comment tags: a reply has the root tags and the parent in lower case", () => {
  assertEquals(commentTags(page, "wss://r/", { id: PARENT, pubkey: B }), [
    ["I", "https://h.example/beans/"],
    ["K", "web"],
    ["e", PARENT, "wss://r/", B],
    ["k", "1111"],
    ["p", B],
  ]);
});

Deno.test("relay hint: first home relay, else first viewer write relay", () => {
  assertEquals(relayHint(["wss://h/"], ["wss://w/"]), "wss://h/");
  assertEquals(relayHint([], ["wss://w/"]), "wss://w/");
  assertEquals(relayHint([], []), "");
});

Deno.test("well-formed comments of a root, parents, filter and key", () => {
  const top = { kind: 1111, tags: commentTags(event, "") };
  const reply = {
    kind: 1111,
    tags: commentTags(event, "", { id: PARENT, pubkey: B }),
  };
  assertEquals(isCommentOf(top, event), true);
  assertEquals(isCommentOf(top, page), false);
  assertEquals(isCommentOf({ kind: 1, tags: top.tags }, event), false);
  assertEquals(
    isCommentOf({ kind: 1111, tags: [["E", ID], ["k", "1"]] }, event),
    false,
  );
  assertEquals(
    isCommentOf({
      kind: 1111,
      tags: [...top.tags, ["I", "https://x.example/"]],
    }, event),
    false,
  );
  assertEquals(parentOf(top, event), undefined);
  assertEquals(parentOf(reply, event), PARENT);
  assertEquals(rootFilter(page, 50), {
    kinds: [1111],
    "#I": ["https://h.example/beans/"],
    limit: 50,
  });
  assertEquals(rootFilter(community), {
    kinds: [1111],
    "#A": [`34550:${A}:garden`],
  });
  assertEquals(rootKey(event), `E:${ID}`);
});
