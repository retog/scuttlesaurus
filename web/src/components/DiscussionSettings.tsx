/**
 * The owner's settings of hosted discussions: the origins whose pages'
 * discussions the node hosts, what happens to comments of visitors, the
 * proof of work asked of them, how long waiting comments and the moderation
 * log are kept, and erasing the log (`DELETE /api/discussions/log`).
 *
 * Contract: docs/SITES.md, 2.2, 2.11 and 2.16 ("In the web client").
 *
 * @module
 */
import { useState } from "preact/hooks";
import {
  type ConfigResponse,
  eraseDiscussionLog,
  putConfig,
  settingOfError,
} from "../lib/api.ts";
import { refreshStatus, status } from "../lib/node.ts";
import {
  type DiscussionsDraft,
  discussionsDraftOf,
  discussionsPatch,
  type Errors,
  validateDiscussions,
} from "../lib/site_settings.ts";
import { Button } from "./Button.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import {
  describeSaveError,
  FieldError,
  LaneChoice,
  ListInput,
  LockedNote,
} from "./SettingsFields.tsx";
import { toast } from "./Toast.tsx";

const VISITOR_TEXT = {
  off: {
    title: "Off",
    text: "The relay refuses comments from people outside your network.",
  },
  moderated: {
    title: "Moderated",
    text: "Each comment from outside waits until you or a moderator admits it.",
  },
} as const;

/** Props of {@link DiscussionSettings}. */
export interface DiscussionSettingsProps {
  config: ConfigResponse;
}

/** The Discussions card of the settings page; nothing on an older node. */
export function DiscussionSettings({ config }: DiscussionSettingsProps) {
  const settings = config.settings.discussions;
  if (!settings) return null;
  return (
    <section class="card settings-card" aria-labelledby="settings-discussions">
      <h2 id="settings-discussions" class="settings-card__title">
        Discussions
      </h2>
      <p class="muted">
        Comments on pages and posts (NIP-22) that this node hosts. People in
        your network and members of your community can always comment. The node
        stores only what was admitted.
      </p>
      <DiscussionsForm
        initial={discussionsDraftOf(settings)}
        locked={new Set(config.locked)}
      />
      <ModerationLog logDays={settings.logDays} />
    </section>
  );
}

function DiscussionsForm(
  { initial, locked }: { initial: DiscussionsDraft; locked: Set<string> },
) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const isLocked = (key: keyof DiscussionsDraft) =>
    locked.has(`discussions.${key}`);
  const ownOrigin = status.value?.discussions?.origins[0] ??
    globalThis.location.origin;

  const set = <K extends keyof DiscussionsDraft>(
    key: K,
    value: DiscussionsDraft[K],
  ) => setDraft((d) => ({ ...d, [key]: value }));

  const save = async () => {
    const found = validateDiscussions(draft);
    setErrors(found);
    setFailure(undefined);
    if (Object.keys(found).length > 0) {
      document.getElementById(`field-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    const patch = discussionsPatch(saved, draft);
    if (Object.keys(patch).length === 0) return;
    setSaving(true);
    try {
      const answer = await putConfig(patch);
      const next = answer.settings.discussions
        ? discussionsDraftOf(answer.settings.discussions)
        : draft;
      setSaved(next);
      setDraft(next);
      toast("Discussion settings saved", "success");
      void refreshStatus();
    } catch (error) {
      const { path, message } = describeSaveError(error, settingOfError);
      if (path) {
        setErrors({ [path]: message });
        document.getElementById(`field-${path}`)?.focus();
      } else {
        setFailure(message);
      }
    } finally {
      setSaving(false);
    }
  };

  const number = (
    key: "powBits" | "pendingDays" | "logDays",
    label: string,
    min: number,
    max: number,
    hint: string,
  ) => (
    <label class="field">
      <span class="field__label">
        {label} <LockedNote locked={isLocked(key)} />
      </span>
      <input
        id={`field-discussions.${key}`}
        class="field__input settings-days"
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={draft[key]}
        disabled={isLocked(key)}
        aria-invalid={errors[`discussions.${key}`] ? "true" : undefined}
        onInput={(e) => set(key, (e.target as HTMLInputElement).value)}
      />
      <small class="muted">{hint}</small>
      <FieldError path={`discussions.${key}`} errors={errors} />
    </label>
  );

  return (
    <form
      class="settings-form"
      aria-label="Discussion settings"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div class="settings-list">
        <span class="field__label">
          Origins <LockedNote locked={isLocked("origins")} />
        </span>
        <p class="muted">
          Comments on pages of these sites are hosted here, besides those on
          this node's own pages (<span class="mono">{ownOrigin}</span>). Add a
          site that embeds the comments of this node.
        </p>
        <ListInput
          path="discussions.origins"
          rows={draft.origins}
          onChange={(rows) => set("origins", rows)}
          disabled={isLocked("origins")}
          placeholder="https://blog.example.org"
          rowLabel={(n) => `Origin ${n}`}
          addLabel="Add origin"
        />
        <FieldError path="discussions.origins" errors={errors} />
      </div>

      <LaneChoice
        path="discussions.visitors"
        legend="Comments from visitors"
        value={draft.visitors}
        onChange={(value) => set("visitors", value)}
        locked={isLocked("visitors")}
        text={VISITOR_TEXT}
      />

      {number(
        "powBits",
        "Proof of work",
        0,
        32,
        "Bits of NIP-13 proof of work asked of comments that wait for a moderator. 0 asks none; 20 takes a phone a few seconds.",
      )}
      {number(
        "pendingDays",
        "Days a waiting comment is kept",
        1,
        90,
        "Comments and join requests nobody decided on are dropped after this many days.",
      )}
      {number(
        "logDays",
        "Days the moderation log is kept",
        0,
        3650,
        "Who admitted, rejected, removed or restored what. 0 keeps no log.",
      )}

      {failure && <p class="form-error" role="alert">{failure}</p>}
      <div class="settings-actions">
        <Button
          variant="ghost"
          disabled={!dirty || saving}
          onClick={() => {
            setDraft(saved);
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

/** What the moderation log is, and the button that erases it. */
function ModerationLog({ logDays }: { logDays: number }) {
  // A new key after erasing puts the button back to its first state.
  const [erased, setErased] = useState(0);
  return (
    <div class="settings-section settings-log">
      <h3 class="settings-section__title">Moderation log</h3>
      <p class="muted">
        {logDays === 0
          ? "No log is kept. "
          : `Entries are kept for ${logDays.toLocaleString()} days. `}
        The log is read only by you and your moderators, is never published, and
        can be erased at any time.
      </p>
      <div class="row">
        <ConfirmButton
          key={erased}
          label="Erase the log"
          question="Erase every entry of the moderation log?"
          onConfirm={async () => {
            await eraseDiscussionLog();
            toast("Moderation log erased", "success");
            setErased((n) => n + 1);
          }}
        />
      </div>
    </div>
  );
}
