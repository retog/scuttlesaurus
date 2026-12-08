/**
 * The owner's community settings: the `community.*` settings of the node
 * (identifier, join requests, visitor posts; `PUT /api/config`) and the
 * community definition (kind 34550 with `d` = the identifier: name,
 * description, image, the node's relay and the moderators), signed by the
 * owner and published to the node's relay. The definition is read from the
 * node before it is rewritten, and all its tags are kept
 * (`lib/community_sets.ts`). A community defined before by the owner's
 * NIP-51 sets alone gets its definition from them on the first save.
 *
 * Contract: docs/SITES.md, 2.2, 2.9, 2.10 and 2.16 ("In the web client").
 *
 * @module
 */
import { Users } from "lucide-preact";
import { useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import { type ConfigResponse, putConfig, settingOfError } from "../lib/api.ts";
import {
  type CommunityEvents,
  fetchCommunity,
  saveCommunity,
} from "../lib/community.ts";
import {
  communityAddress,
  communityEdit,
  type CommunityFields,
  communityFieldsOf,
  legacyFieldsOf,
  listedPubkeys,
  moderatorsOf,
} from "../lib/community_sets.ts";
import { useAsync } from "../lib/hooks.ts";
import { refreshStatus, status } from "../lib/node.ts";
import { toNpub } from "../lib/nostr.ts";
import { session } from "../lib/session.ts";
import {
  type CommunityDraft,
  communityDraftOf,
  communityPatch,
  type Errors,
  parseModerators,
  validateCommunity,
} from "../lib/site_settings.ts";
import { AuthorName } from "./AuthorName.tsx";
import { Button } from "./Button.tsx";
import { ImageField, isHttpUrl } from "./EditProfileDialog.tsx";
import { EmptyState } from "./EmptyState.tsx";
import {
  describeSaveError,
  FieldError,
  LaneChoice,
  ListInput,
  LockedNote,
} from "./SettingsFields.tsx";
import { Skeleton } from "./Spinner.tsx";
import { toast } from "./Toast.tsx";

const JOIN_TEXT = {
  off: {
    title: "Off",
    text: "Only moderators add members, from a person's profile.",
  },
  moderated: {
    title: "Moderated",
    text: "Visitors can ask to become members. A moderator accepts or rejects.",
  },
} as const;

const POSTS_TEXT = {
  off: { title: "Off", text: "Only members may post in the community." },
  moderated: {
    title: "Moderated",
    text: "Visitors can post. Each post waits until a moderator admits it.",
  },
} as const;

/** The parts of the definition the form edits. */
interface SetsDraft extends CommunityFields {
  /** Moderators other than the owner, as typed (npub or hex). */
  moderators: string[];
}

/**
 * The form's view of what defines the community: the definition, else the
 * sets that defined it before (title of the owner's member set, the
 * `<id>-moderators` set).
 */
function draftOf(events: CommunityEvents, owner: string): SetsDraft {
  const fields = events.definition
    ? communityFieldsOf(events.definition)
    : legacyFieldsOf(events.legacy?.members);
  const moderators = events.definition
    ? moderatorsOf(events.definition)
    : listedPubkeys(events.legacy?.moderators);
  return {
    ...fields,
    moderators: moderators.filter((pubkey) => pubkey !== owner).map(toNpub),
  };
}

/** Props of {@link CommunitySettings}. */
export interface CommunitySettingsProps {
  config: ConfigResponse;
}

/** The Community card of the settings page; nothing on an older node. */
export function CommunitySettings({ config }: CommunitySettingsProps) {
  const settings = config.settings.community;
  const owner = session.value?.pubkey;
  const [saved, setSaved] = useState<CommunityDraft | undefined>(() =>
    settings ? communityDraftOf(settings) : undefined
  );
  const [version, setVersion] = useState(0);
  const id = saved?.id ?? "";
  const sets = useAsync(
    () =>
      owner && id
        ? fetchCommunity(owner, id)
        : Promise.resolve({} as CommunityEvents),
    [owner, id, version],
  );
  if (!saved || !owner) return null;

  let body;
  if (sets.loading) {
    body = <Skeleton count={4} />;
  } else if (!sets.data) {
    body = (
      <EmptyState
        title="The community could not be read"
        icon={<Users size={36} />}
        tone="error"
        action={
          <Button variant="secondary" onClick={sets.reload}>
            Try again
          </Button>
        }
      >
        {sets.error?.message ?? "The node's relay did not answer."}
      </EmptyState>
    );
  } else {
    body = (
      <CommunityForm
        key={`${id}|${version}`}
        owner={owner}
        saved={saved}
        sets={draftOf(sets.data, owner)}
        defined={sets.data.definition !== undefined}
        locked={new Set(config.locked)}
        onSaved={(next) => {
          setSaved(next);
          setVersion((n) => n + 1);
        }}
      />
    );
  }

  return (
    <section class="card settings-card" aria-labelledby="settings-community">
      <h2 id="settings-community" class="settings-card__title">Community</h2>
      <p class="muted">
        A named group of people who may post to a shared space on this node,
        whether or not you follow them. Moderators add members from a person's
        profile.
      </p>
      {id && (
        <p class="muted">
          Address:{" "}
          <span class="mono settings-address">
            {communityAddress(owner, id)}
          </span>
        </p>
      )}
      {body}
    </section>
  );
}

function CommunityForm(
  props: {
    owner: string;
    saved: CommunityDraft;
    sets: SetsDraft;
    /** Whether the community definition is published. */
    defined: boolean;
    locked: Set<string>;
    onSaved: (next: CommunityDraft) => void;
  },
) {
  const { owner, saved, locked } = props;
  const [draft, setDraft] = useState(saved);
  // The settings as the node has them: `saved` until a save stored the
  // config but not the sets (the form then stays, with what was typed).
  const [base, setBase] = useState(saved);
  const [sets, setSets] = useState(props.sets);
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  // An identifier without a definition yet: saving publishes one.
  const setsDirty = JSON.stringify(sets) !== JSON.stringify(props.sets) ||
    (!props.defined && base.id !== "");
  // The identifier changed on the node, the sets of the new one not yet.
  const setsPending = base.id !== saved.id;
  const dirty = setsDirty || setsPending ||
    JSON.stringify(draft) !== JSON.stringify(base);
  const isLocked = (key: keyof CommunityDraft) =>
    locked.has(`community.${key}`);
  const hasId = draft.id.trim() !== "";

  const set = <K extends keyof CommunityDraft>(
    key: K,
    value: CommunityDraft[K],
  ) => setDraft((d) => ({ ...d, [key]: value }));
  const setField = <K extends keyof SetsDraft>(key: K, value: SetsDraft[K]) =>
    setSets((s) => ({ ...s, [key]: value }));

  const check = (): Errors => {
    const found = validateCommunity(draft);
    const { invalid } = parseModerators(sets.moderators);
    if (invalid.length > 0) {
      found["community.moderators"] = `“${
        invalid[0]
      }” is not an npub or a public key.`;
    }
    if (sets.image.trim() && !isHttpUrl(sets.image.trim())) {
      found["community.image"] = "Use a full link starting with https://";
    }
    return found;
  };

  const save = async () => {
    const found = check();
    setErrors(found);
    setFailure(undefined);
    if (Object.keys(found).length > 0) {
      document.getElementById(`field-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    setSaving(true);
    let next = base;
    try {
      const patch = communityPatch(base, draft);
      if (Object.keys(patch).length > 0) {
        const answer = await putConfig(patch);
        next = answer.settings.community
          ? communityDraftOf(answer.settings.community)
          : draft;
        // The status says the node's relay, which the definition names; a
        // changed config may change it.
        await refreshStatus();
      }
    } catch (error) {
      const { path, message } = describeSaveError(error, settingOfError);
      if (path) {
        setErrors({ [path]: message });
        document.getElementById(`field-${path}`)?.focus();
      } else {
        setFailure(message);
      }
      setSaving(false);
      return;
    }
    try {
      if (next.id && (setsDirty || next.id !== saved.id)) {
        // Only what was changed in the form is applied to the definition as
        // it is now; for another identifier, or for a community without a
        // definition yet, all that the form shows.
        const after = {
          ...sets,
          moderators: parseModerators(sets.moderators).pubkeys,
        };
        const before = next.id === saved.id && props.defined
          ? {
            ...props.sets,
            moderators: parseModerators(props.sets.moderators).pubkeys,
          }
          : { name: "", description: "", image: "", moderators: [] };
        if (!status.value?.relayUrl) await refreshStatus();
        const relay = status.value?.relayUrl;
        // Without the relay the definition would lack its `relay` tag, and
        // once it exists the form would not offer to publish it again.
        if (!relay) {
          throw new Error(
            "the node's relay address is not known yet. Try saving again.",
          );
        }
        await saveCommunity(next.id, communityEdit(before, after), relay);
      }
      toast("Community saved", "success");
      props.onSaved(next);
    } catch (error) {
      // The form stays as typed, with the message; saving again publishes
      // the sets (the config is not sent again).
      setBase(next);
      setFailure(
        `The settings were saved, but the community's definition was not: ${
          explainRefusal(error)
        }`,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      class="settings-form"
      aria-label="Community settings"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label class="field">
        <span class="field__label">
          Identifier <LockedNote locked={isLocked("id")} />
        </span>
        <input
          id="field-community.id"
          class="field__input mono"
          type="text"
          spellcheck={false}
          autoComplete="off"
          maxLength={32}
          placeholder="garden"
          value={draft.id}
          disabled={isLocked("id")}
          aria-invalid={errors["community.id"] ? "true" : undefined}
          onInput={(e) =>
            set("id", (e.target as HTMLInputElement).value.toLowerCase())}
        />
        <small class="muted">
          Lower-case letters, digits and dashes. Pages name the community by it.
          Leave empty for no community.
        </small>
        <FieldError path="community.id" errors={errors} />
      </label>

      <fieldset class="settings-section" disabled={!hasId}>
        <legend class="settings-section__title">Name and moderators</legend>
        <p class="muted">
          Published as your community definition (kind 34550), so that other
          clients see it too. Members stay in the moderators' member lists.
        </p>
        {!props.defined && hasId && (
          <p class="muted" role="status">
            This community has no definition yet. Save to publish it.
          </p>
        )}
        <label class="field">
          <span class="field__label">Name</span>
          <input
            id="field-community.name"
            class="field__input"
            type="text"
            maxLength={80}
            placeholder={draft.id || "Mara's garden"}
            value={sets.name}
            onInput={(e) =>
              setField("name", (e.target as HTMLInputElement).value)}
          />
        </label>
        <label class="field">
          <span class="field__label">Description</span>
          <textarea
            id="field-community.description"
            class="field__input"
            rows={2}
            maxLength={500}
            value={sets.description}
            onInput={(e) =>
              setField(
                "description",
                (e.target as HTMLTextAreaElement).value,
              )}
          />
        </label>
        <div id="field-community.image">
          <ImageField
            label="Image"
            kind="picture"
            value={sets.image}
            pubkey={owner}
            onChange={(value) => setField("image", value)}
          />
          <FieldError path="community.image" errors={errors} />
        </div>
        <div class="settings-list">
          <span class="field__label">Moderators</span>
          <p class="muted">
            You are always a moderator. Moderators admit and remove comments,
            and add and remove members.
          </p>
          <ListInput
            path="community.moderators"
            rows={sets.moderators}
            onChange={(rows) => setField("moderators", rows)}
            disabled={!hasId}
            placeholder="npub1…"
            rowLabel={(n) => `Moderator ${n}`}
            addLabel="Add moderator"
            after={(row) => {
              const pubkey = parseModerators([row]).pubkeys[0];
              return pubkey
                ? (
                  <span class="settings-list__who">
                    <AuthorName pubkey={pubkey} showHops={false} />
                  </span>
                )
                : null;
            }}
          />
          <FieldError path="community.moderators" errors={errors} />
        </div>
      </fieldset>

      <LaneChoice
        path="community.joinRequests"
        legend="Join requests"
        value={draft.joinRequests}
        onChange={(value) => set("joinRequests", value)}
        locked={isLocked("joinRequests")}
        text={JOIN_TEXT}
      />
      <LaneChoice
        path="community.visitorPosts"
        legend="Posts from visitors"
        value={draft.visitorPosts}
        onChange={(value) => set("visitorPosts", value)}
        locked={isLocked("visitorPosts")}
        text={POSTS_TEXT}
      />

      {failure && <p class="form-error" role="alert">{failure}</p>}
      <div class="settings-actions">
        <Button
          variant="ghost"
          disabled={!dirty || saving}
          onClick={() => {
            setDraft(base);
            setSets(props.sets);
            setErrors({});
            setFailure(undefined);
          }}
        >
          Discard changes
        </Button>
        <Button
          variant="primary"
          type="submit"
          disabled={!dirty}
          loading={saving}
        >
          Save changes
        </Button>
      </div>
    </form>
  );
}
