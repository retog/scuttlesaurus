/**
 * The owner's settings of hosted discussions and of the community, as the
 * settings page edits them: drafts made from `GET /api/config`, checks of the
 * documented ranges, and the `PUT /api/config` patch with only what changed.
 * Pure functions, so that they can be tested without a browser.
 *
 * Contract: docs/SITES.md, 2.2 (the settings) and 2.16 ("In the web client").
 *
 * @module
 */
import type {
  CommunityConfig,
  ConfigPatch,
  ConfiguredRole,
  DiscussionsConfig,
  Lane,
  RoleVisibility,
} from "../../../src/types.ts";
import { parsePubkey } from "./nostr.ts";

/** Field errors by dotted setting path (`discussions.powBits`). */
export type Errors = Record<string, string>;

/** The discussion settings as the form holds them: numbers as typed text. */
export interface DiscussionsDraft {
  /** Origins besides the node's own, one per row as typed. */
  origins: string[];
  visitors: Lane;
  powBits: string;
  pendingDays: string;
  logDays: string;
}

/** A configured role as the form holds it (docs/SITES.md, 2.10). */
export interface RoleDraft {
  id: string;
  name: string;
  requests: Lane;
  visibility: RoleVisibility;
}

/** The community settings as the form holds them. */
export interface CommunityDraft {
  /** The identifier; empty for no community. */
  id: string;
  joinRequests: Lane;
  visitorPosts: Lane;
  /** The configured roles, in order. */
  roles: RoleDraft[];
}

/** The community settings as `GET /api/config` returns them. */
export type CommunitySettings =
  & Omit<CommunityConfig, "id" | "roles">
  & {
    id?: string | null;
    /** Absent on a node older tha configured roles. */
    roles?: ConfiguredRole[];
  };

/** The draft of saved discussion settings. */
export function discussionsDraftOf(saved: DiscussionsConfig): DiscussionsDraft {
  return {
    origins: [...saved.origins],
    visitors: saved.visitors,
    powBits: String(saved.powBits),
    pendingDays: String(saved.pendingDays),
    logDays: String(saved.logDays),
  };
}

/** The draft of saved community settings. */
export function communityDraftOf(saved: CommunitySettings): CommunityDraft {
  return {
    id: saved.id ?? "",
    joinRequests: saved.joinRequests,
    visitorPosts: saved.visitorPosts,
    roles: (saved.roles ?? []).map((role) => ({ ...role })),
  };
}

const WHOLE = /^\d+$/;

function inRange(text: string, min: number, max: number): boolean {
  const value = Number(text.trim());
  return WHOLE.test(text.trim()) && value >= min && value <= max;
}

/**
 * An origin as the node stores it (`https://host[:port]`), or `null` for
 * text that is not an http or https origin. A trailing `/` is allowed.
 */
export function normalizeOrigin(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (
    (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash ||
    url.username || url.password
  ) {
    return null;
  }
  return url.origin;
}

/** The origins of a draft: normalized, without empty rows and repeats. */
export function draftOrigins(draft: DiscussionsDraft): string[] {
  const origins: string[] = [];
  for (const row of draft.origins) {
    if (row.trim() === "") continue;
    const origin = normalizeOrigin(row) ?? row.trim();
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/** Checks the documented ranges of the discussion settings. */
export function validateDiscussions(draft: DiscussionsDraft): Errors {
  const errors: Errors = {};
  const bad = draft.origins.find((row) =>
    row.trim() !== "" && normalizeOrigin(row) === null
  );
  if (bad !== undefined) {
    errors["discussions.origins"] =
      `“${bad.trim()}” is not an origin such as https://blog.example.org.`;
  }
  if (!inRange(draft.powBits, 0, 32)) {
    errors["discussions.powBits"] = "A whole number from 0 to 32.";
  }
  if (!inRange(draft.pendingDays, 1, 90)) {
    errors["discussions.pendingDays"] = "A whole number of days, 1 to 90.";
  }
  if (!inRange(draft.logDays, 0, 3650)) {
    errors["discussions.logDays"] = "A whole number of days, 0 to 3650.";
  }
  return errors;
}

/** The identifier rule of `COMMUNITY`. */
export const COMMUNITY_ID = /^[a-z0-9-]{1,32}$/;

/** The identifier rule of a configured role. */
export const ROLE_ID = /^[a-z0-9-]{1,32}$/;
/** Longest name of a configured role. */
export const MAX_ROLE_NAME = 80;
/** Most configured roles. */
export const MAX_ROLES = 20;

/**
 * Checks the community identifier (empty means no community) and the
 * configured roles: identifiers by the rule of 2.10, unique and not
 * `moderator` or `moderators`, names 1 to {@link MAX_ROLE_NAME} characters. Errors of a role
 * are under `community.roles.<index>.id` and `.name`.
 */
export function validateCommunity(draft: CommunityDraft): Errors {
  const errors: Errors = {};
  const id = draft.id.trim();
  if (
    id !== "" && (!COMMUNITY_ID.test(id) || id.endsWith("-moderators"))
  ) {
    errors["community.id"] =
      "1 to 32 characters: a to z, 0 to 9 and -, not ending in -moderators.";
  }
  if (draft.roles.length > MAX_ROLES) {
    errors["community.roles"] = `At most ${MAX_ROLES} roles.`;
  }
  const seen = new Set<string>();
  draft.roles.forEach((role, i) => {
    const roleId = role.id.trim();
    if (
      !ROLE_ID.test(roleId) || roleId === "moderator" ||
      roleId === "moderators"
    ) {
      errors[`community.roles.${i}.id`] =
        "1 to 32 characters: a to z, 0 to 9 and -, not moderator(s).";
    } else if (seen.has(roleId)) {
      errors[`community.roles.${i}.id`] = "Another role has this identifier.";
    }
    seen.add(roleId);
    const name = role.name.trim();
    if (name === "" || [...name].length > MAX_ROLE_NAME) {
      errors[`community.roles.${i}.name`] =
        `A name of 1 to ${MAX_ROLE_NAME} characters.`;
    }
  });
  return errors;
}

/** The roles of a draft as the node stores them. */
export function draftRoles(draft: CommunityDraft): ConfiguredRole[] {
  return draft.roles.map((role) => ({
    id: role.id.trim(),
    name: role.name.trim(),
    requests: role.requests,
    visibility: role.visibility,
  }));
}

/**
 * The patch of the discussion settings that differ from the saved ones;
 * `{}` when nothing changed.
 */
export function discussionsPatch(
  saved: DiscussionsDraft,
  draft: DiscussionsDraft,
): ConfigPatch {
  const change: NonNullable<ConfigPatch["discussions"]> = {};
  const origins = draftOrigins(draft);
  if (origins.join() !== draftOrigins(saved).join()) change.origins = origins;
  if (draft.visitors !== saved.visitors) change.visitors = draft.visitors;
  for (const key of ["powBits", "pendingDays", "logDays"] as const) {
    if (draft[key].trim() !== saved[key].trim()) {
      change[key] = Number(draft[key].trim());
    }
  }
  return Object.keys(change).length > 0 ? { discussions: change } : {};
}

/**
 * The patch of the community settings that differ from the saved ones; an
 * emptied identifier is sent as `""`, which removes the community.
 */
export function communityPatch(
  saved: CommunityDraft,
  draft: CommunityDraft,
): ConfigPatch {
  const change: NonNullable<ConfigPatch["community"]> = {};
  if (draft.id.trim() !== saved.id.trim()) change.id = draft.id.trim();
  if (draft.joinRequests !== saved.joinRequests) {
    change.joinRequests = draft.joinRequests;
  }
  if (draft.visitorPosts !== saved.visitorPosts) {
    change.visitorPosts = draft.visitorPosts;
  }
  const roles = draftRoles(draft);
  if (JSON.stringify(roles) !== JSON.stringify(draftRoles(saved))) {
    change.roles = roles;
  }
  return Object.keys(change).length > 0 ? { community: change } : {};
}

/**
 * The moderators of a draft as hex pubkeys (from npubs, nprofiles or hex),
 * without empty rows and repeats, and the rows that are not keys.
 */
export function parseModerators(
  rows: readonly string[],
): { pubkeys: string[]; invalid: string[] } {
  const pubkeys: string[] = [];
  const invalid: string[] = [];
  for (const row of rows) {
    const text = row.trim();
    if (text === "") continue;
    const pubkey = parsePubkey(text.replace(/^nostr:/, ""));
    if (!pubkey) invalid.push(text);
    else if (!pubkeys.includes(pubkey)) pubkeys.push(pubkey);
  }
  return { pubkeys, invalid };
}
