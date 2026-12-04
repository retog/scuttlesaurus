/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { documentWith, installMemoryStorage } from "../testing/dom.ts";
import {
  defaultViewerRelays,
  effectiveViewerRelays,
  homeRelaysOf,
  loadViewerRelays,
  nip65Relays,
  normalizeRelayUrl,
  onViewerRelays,
  parseRelayList,
  relayRows,
  setViewerRelays,
  VIEWER_RELAYS_KEY,
} from "./relays.ts";

Deno.test("relay URLs are normalized as relay IRIs", () => {
  assertEquals(
    normalizeRelayUrl("wss://Relay.Example.com"),
    "wss://relay.example.com/",
  );
  assertEquals(
    normalizeRelayUrl("wss://relay.example.com:443/"),
    "wss://relay.example.com/",
  );
  assertEquals(
    normalizeRelayUrl("https://relay.example.com/"),
    "wss://relay.example.com/",
  );
  assertEquals(normalizeRelayUrl("relay.example.com"), undefined);
  assertEquals(normalizeRelayUrl("ftp://relay.example.com"), undefined);
  assertEquals(
    parseRelayList("wss://a.example  wss://A.example/, ws://b.example"),
    ["wss://a.example/", "ws://b.example/"],
  );
});

Deno.test("viewer relays: stored under ss-relays, defaults, change events", () => {
  const storage = installMemoryStorage();
  assertEquals(loadViewerRelays(), defaultViewerRelays());
  storage.setItem(VIEWER_RELAYS_KEY, "{broken");
  assertEquals(loadViewerRelays(), defaultViewerRelays());
  const seen: unknown[] = [];
  const off = onViewerRelays((r) => seen.push(r));
  const saved = setViewerRelays({
    home: false,
    nip65: true,
    read: ["wss://R.example", "nonsense"],
    write: [],
  });
  off();
  assertEquals(saved, {
    home: false,
    nip65: true,
    read: ["wss://r.example/"],
    write: [],
  });
  assertEquals(loadViewerRelays(), saved);
  assertEquals(JSON.parse(storage.getItem(VIEWER_RELAYS_KEY)!), saved);
  assertEquals(seen, [saved]);
});

Deno.test("NIP-65: r tags without marker are read and write", () => {
  assertEquals(
    nip65Relays({
      tags: [
        ["r", "wss://both.example"],
        ["r", "wss://read.example", "read"],
        ["r", "wss://write.example/", "write"],
        ["r", "nonsense"],
        ["p", "wss://ignored.example"],
      ],
    }),
    {
      read: ["wss://both.example/", "wss://read.example/"],
      write: ["wss://both.example/", "wss://write.example/"],
    },
  );
});

Deno.test("effective viewer relays: union, without home relays, schemes, cut to 8", () => {
  const many = Array.from({ length: 12 }, (_, i) => `wss://r${i}.example/`);
  const settings = {
    home: true,
    nip65: true,
    read: [
      "wss://home.example",
      "wss://manual.example/",
      "ws://plain.example/",
    ],
    write: many,
  };
  const list = {
    read: ["wss://list.example/", "wss://manual.example"],
    write: [],
  };
  const secure = effectiveViewerRelays(
    settings,
    list,
    ["wss://home.example/"],
    "https:",
  );
  assertEquals(secure.read, ["wss://manual.example/", "wss://list.example/"]);
  assertEquals(secure.write, many.slice(0, 8));
  const plain = effectiveViewerRelays(
    settings,
    list,
    ["wss://home.example/"],
    "http:",
  );
  assertEquals(plain.read, [
    "wss://manual.example/",
    "ws://plain.example/",
    "wss://list.example/",
  ]);
  // Without nip65 the list is ignored.
  assertEquals(
    effectiveViewerRelays({ ...settings, nip65: false }, list, [], "https:")
      .read,
    ["wss://home.example/", "wss://manual.example/"],
  );
});

Deno.test("home relays: the schemes of viewer relays, the attribute before the meta element", async () => {
  const doc = documentWith(
    '<ss-comments relays="ws://plain.example wss://secure.example"></ss-comments>' +
      '<ss-comments relays="ws://plain.example"></ss-comments>' +
      "<ss-comments></ss-comments>",
  );
  const meta = doc.createElement("meta");
  meta.setAttribute("name", "ss-relays");
  meta.setAttribute("content", "ws://meta-plain.example wss://meta.example");
  doc.head.append(meta);
  const [both, plainOnly, none] = Array.from(
    doc.querySelectorAll("ss-comments"),
  );
  // An HTTPS page cannot open `ws:` (the browser throws): left out.
  assertEquals(await homeRelaysOf(both, "https:"), [
    "wss://secure.example/",
  ]);
  // Nothing usable in the attribute: the meta element, also filtered.
  assertEquals(await homeRelaysOf(plainOnly, "https:"), [
    "wss://meta.example/",
  ]);
  assertEquals(await homeRelaysOf(none, "https:"), ["wss://meta.example/"]);
  // Over HTTP both schemes are used.
  assertEquals(await homeRelaysOf(both, "http:"), [
    "ws://plain.example/",
    "wss://secure.example/",
  ]);
  assertEquals(await homeRelaysOf(plainOnly, "http:"), [
    "ws://plain.example/",
  ]);
});

Deno.test("ss-relays rows: home, manual, nip65; a relay once", () => {
  const rows = relayRows(
    ["wss://home.example/"],
    {
      home: false,
      nip65: true,
      read: ["wss://m.example/"],
      write: ["wss://w.example/", "wss://home.example/"],
    },
    { read: ["wss://m.example/", "wss://l.example/"], write: [] },
  );
  assertEquals(rows, [
    { url: "wss://home.example/", group: "home", read: true, write: false },
    { url: "wss://m.example/", group: "manual", read: true, write: false },
    { url: "wss://w.example/", group: "manual", read: false, write: true },
    { url: "wss://l.example/", group: "nip65", read: true, write: false },
  ]);
});
