/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { npubEncode } from "@nostr/tools/nip19";
import {
  communityDraftOf,
  communityPatch,
  discussionsDraftOf,
  discussionsPatch,
  normalizeOrigin,
  parseModerators,
  validateCommunity,
  validateDiscussions,
} from "./site_settings.ts";

const SAVED = {
  origins: ["https://blog.example.org"],
  visitors: "off" as const,
  powBits: 0,
  pendingDays: 14,
  logDays: 365,
};

Deno.test("an unchanged draft makes an empty patch", () => {
  const draft = discussionsDraftOf(SAVED);
  assertEquals(discussionsPatch(draft, draft), {});
  const community = communityDraftOf({
    id: null,
    joinRequests: "off",
    visitorPosts: "off",
  });
  assertEquals(community.roles, [], "an older node has no roles");
  assertEquals(community.id, "");
  assertEquals(communityPatch(community, community), {});
});

Deno.test("the discussions patch holds only what changed, as numbers", () => {
  const saved = discussionsDraftOf(SAVED);
  const draft = {
    ...saved,
    visitors: "moderated" as const,
    powBits: " 20 ",
    origins: ["https://blog.example.org/", "", "HTTPS://Other.Example:8443"],
  };
  assertEquals(discussionsPatch(saved, draft), {
    discussions: {
      origins: ["https://blog.example.org", "https://other.example:8443"],
      visitors: "moderated",
      powBits: 20,
    },
  });
});

Deno.test("an origin written differently is not a change", () => {
  const saved = discussionsDraftOf(SAVED);
  assertEquals(
    discussionsPatch(saved, {
      ...saved,
      origins: ["https://blog.example.org/", ""],
    }),
    {},
  );
  assertEquals(
    discussionsPatch(saved, { ...saved, origins: [] }),
    { discussions: { origins: [] } },
  );
});

Deno.test("discussion values outside their ranges are errors", () => {
  const draft = {
    ...discussionsDraftOf(SAVED),
    origins: ["https://ok.example", "https://x.example/blog"],
    powBits: "33",
    pendingDays: "0",
    logDays: "-1",
  };
  assertEquals(Object.keys(validateDiscussions(draft)).sort(), [
    "discussions.logDays",
    "discussions.origins",
    "discussions.pendingDays",
    "discussions.powBits",
  ]);
  assertEquals(validateDiscussions(discussionsDraftOf(SAVED)), {});
});

Deno.test("normalizeOrigin accepts only http and https origins", () => {
  assertEquals(
    normalizeOrigin("https://Blog.Example.org/"),
    "https://blog.example.org",
  );
  assertEquals(
    normalizeOrigin("http://localhost:8000"),
    "http://localhost:8000",
  );
  assertEquals(normalizeOrigin("ftp://example.org"), null);
  assertEquals(normalizeOrigin("https://example.org/page"), null);
  assertEquals(normalizeOrigin("example.org"), null);
});

Deno.test("the community patch sends an emptied id as an empty string", () => {
  const saved = communityDraftOf({
    id: "garden",
    joinRequests: "off",
    visitorPosts: "off",
    roles: [],
  });
  assertEquals(communityPatch(saved, { ...saved, id: "" }), {
    community: { id: "" },
  });
  assertEquals(
    communityPatch(saved, {
      ...saved,
      id: " beans ",
      visitorPosts: "moderated",
    }),
    { community: { id: "beans", visitorPosts: "moderated" } },
  );
});

Deno.test("community identifiers follow the rule of COMMUNITY", () => {
  const draft = {
    id: "",
    joinRequests: "off" as const,
    visitorPosts: "off" as const,
    roles: [],
  };
  assertEquals(validateCommunity(draft), {});
  assertEquals(validateCommunity({ ...draft, id: "garden-2" }), {});
  for (const id of ["Garden", "a b", "x".repeat(33), "garden-moderators"]) {
    assertEquals(Object.keys(validateCommunity({ ...draft, id })), [
      "community.id",
    ]);
  }
});

Deno.test("parseModerators reads npubs and hex keys", () => {
  const hex = "ab".repeat(32);
  const npub = npubEncode(hex);
  assertEquals(
    parseModerators([npub, "", ` ${hex} `, "nostr:" + npub, "nobody"]),
    {
      pubkeys: [hex],
      invalid: ["nobody"],
    },
  );
});

Deno.test("additional roles: checked, trimmed, and sent only when changed", () => {
  const role = {
    id: "association",
    name: "Association member",
    requests: "moderated" as const,
    visibility: "private" as const,
  };
  const saved = communityDraftOf({
    id: "garden",
    joinRequests: "off",
    visitorPosts: "off",
    roles: [role],
  });
  assertEquals(communityPatch(saved, saved), {});
  // The draft is a copy: editing it leaves the saved roles alone.
  const draft = communityDraftOf({ ...saved, roles: saved.roles });
  draft.roles[0].name = " Member of the association ";
  assertEquals(saved.roles[0].name, "Association member");
  assertEquals(communityPatch(saved, draft), {
    community: { roles: [{ ...role, name: "Member of the association" }] },
  });
  assertEquals(communityPatch(saved, { ...saved, roles: [] }), {
    community: { roles: [] },
  });

  const bad = {
    ...saved,
    roles: [
      role,
      { ...role, name: "" },
      { ...role, id: "moderators" },
      { ...role, id: "Board" },
    ],
  };
  assertEquals(Object.keys(validateCommunity(bad)).sort(), [
    "community.roles.1.id",
    "community.roles.1.name",
    "community.roles.2.id",
    "community.roles.3.id",
  ]);
  assertEquals(validateCommunity(saved), {});
});
