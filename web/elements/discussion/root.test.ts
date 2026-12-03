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

const page: Root = { type: "page", url: "https://h.example/beans/" };
const event: Root = { type: "event", id: ID, kind: 1, author: A };
const community: Root = {
  type: "address",
  address: `30000:${A}:garden`,
  kind: 30000,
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
    ["A", `30000:${A}:garden`, "wss://your.host/"],
    ["K", "30000"],
    ["P", A],
    ["a", `30000:${A}:garden`, "wss://your.host/"],
    ["k", "30000"],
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
    "#A": [`30000:${A}:garden`],
  });
  assertEquals(rootKey(event), `E:${ID}`);
});
