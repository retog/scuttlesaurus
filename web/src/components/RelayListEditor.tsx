/**
 * The signed-in person's relay list (NIP-65, kind 10002), to view and edit:
 * each relay with its read and write markers, adding and removing relays, and
 * publishing the result as a new kind 10002.
 *
 * Outbox clients, and this node's replicator, fetch a person's notes from the
 * write relays of their list. So three kinds of relays are suggested when the
 * list does not name them as write relays: the node's own relay, the relays
 * the node has actually received the person's events from, and the relays the
 * people in their network write to (direct follows first). Suggested relays
 * the node currently fails to reach are marked.
 *
 * @module
 */
import { Plus, RotateCcw, X } from "lucide-preact";
import { useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import { formatCount } from "../lib/format.ts";
import { useAsync } from "../lib/hooks.ts";
import { status } from "../lib/node.ts";
import {
  fetchNetworkRelays,
  fetchSeenRelays,
  loadRelayList,
  missingSeenRelays,
  networkSuggestions,
  normalizeRelayUrl,
  parseRelayList,
  type RelayEntry,
  RelayListChangedError,
  sameRelayList,
  saveRelayList,
  unreachableRelays,
} from "../lib/relay_list.ts";
import { Button, IconButton } from "./Button.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { Skeleton } from "./Spinner.tsx";
import { toast } from "./Toast.tsx";

/** Props of {@link RelayListEditor}. */
export interface RelayListEditorProps {
  /** Hex public key of the signed-in person, whose list this is. */
  pubkey: string;
}

/** The relay list card: loads the current list, then shows the editor. */
export function RelayListEditor({ pubkey }: RelayListEditorProps) {
  const list = useAsync(() => loadRelayList(pubkey), [pubkey]);

  let body;
  if (list.loading && !list.data && !list.error) {
    body = <Skeleton count={3} />;
  } else if (list.error && !list.data) {
    body = (
      <EmptyState
        title="Your relay list could not be loaded"
        tone="error"
        action={
          <Button variant="secondary" onClick={list.reload}>
            Try again
          </Button>
        }
      >
        {list.error.message}
      </EmptyState>
    );
  } else {
    body = (
      <Editor
        // A new list from the node (after a save or reload) starts afresh.
        key={list.data?.id ?? "none"}
        pubkey={pubkey}
        base={list.data}
        reload={list.reload}
      />
    );
  }

  return (
    <section class="card settings-card" aria-labelledby="settings-relays">
      <h2 id="settings-relays" class="settings-card__title">Your relays</h2>
      <p class="muted">
        Your relay list tells other clients where you publish (write) and where
        to reach you (read). This node fetches your notes from your write
        relays, so name the relays that hold them.
      </p>
      {body}
    </section>
  );
}

type Base = Awaited<ReturnType<typeof loadRelayList>>;

function Editor(
  { pubkey, base, reload }: {
    pubkey: string;
    base: Base;
    reload: () => void;
  },
) {
  const saved = parseRelayList(base);
  const [draft, setDraft] = useState<RelayEntry[]>(saved);
  const [adding, setAdding] = useState("");
  const [addError, setAddError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const seen = useAsync(() => fetchSeenRelays(pubkey), [pubkey]);
  const network = useAsync(() => fetchNetworkRelays(pubkey), [pubkey]);

  const dirty = !sameRelayList(draft, saved);
  const nodeRelay = status.value?.relayUrl
    ? normalizeRelayUrl(status.value.relayUrl)
    : undefined;
  const nodeEntry = nodeRelay
    ? draft.find((e) => normalizeRelayUrl(e.url) === nodeRelay)
    : undefined;
  const suggestions = missingSeenRelays(
    seen.data ?? [],
    draft,
    nodeRelay ? [nodeRelay] : [],
  );
  const popular = networkSuggestions(network.data ?? [], draft, [
    ...(nodeRelay ? [nodeRelay] : []),
    ...suggestions.map((relay) => relay.url),
  ]);
  const unreachable = unreachableRelays(
    status.value?.replication?.relays ?? [],
  );
  const hasWrite = draft.some((e) => e.write);

  const update = (index: number, change: Partial<RelayEntry>) =>
    setDraft(draft.map((e, i) => (i === index ? { ...e, ...change } : e)));

  /** Add `url`, or turn on `write` (or `read`) for it when it is listed. */
  const addRelay = (
    url: string,
    use: { read: boolean; write: boolean },
  ): boolean => {
    const normalized = normalizeRelayUrl(url);
    if (!normalized) return false;
    const index = draft.findIndex((e) =>
      normalizeRelayUrl(e.url) === normalized
    );
    if (index >= 0) {
      update(index, {
        read: draft[index].read || use.read,
        write: draft[index].write || use.write,
      });
    } else {
      setDraft([...draft, { url: normalized, ...use }]);
    }
    return true;
  };

  const submitAdd = (e: Event) => {
    e.preventDefault();
    if (!adding.trim()) return;
    if (addRelay(adding, { read: true, write: true })) {
      setAdding("");
      setAddError(undefined);
    } else {
      setAddError("Use a relay address such as wss://relay.example.com/");
    }
  };

  const save = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    setFailure(undefined);
    try {
      await saveRelayList(draft, base);
      toast("Relay list published", "success");
      reload();
    } catch (error) {
      if (error instanceof RelayListChangedError) setChangedElsewhere(true);
      setFailure(
        error instanceof RelayListChangedError
          ? error.message
          : explainRefusal(error),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <form class="settings-form" onSubmit={save}>
      {!base && (
        <p class="form-note" role="note">
          You have no relay list yet. Add the relays you publish to.
        </p>
      )}

      <div class="settings-list relay-list" role="list">
        {draft.map((entry, index) => (
          <div class="relay-list__row" role="listitem" key={entry.url}>
            <span class="mono relay-list__url" title={entry.url}>
              {entry.url}
              {entry.url === nodeRelay && (
                <small class="muted relay-list__note">this node</small>
              )}
            </span>
            <span class="relay-list__controls">
              <label class="relay-list__flag">
                <input
                  type="checkbox"
                  checked={entry.read}
                  onChange={(e) =>
                    update(index, {
                      read: (e.target as HTMLInputElement).checked,
                    })}
                />
                Read
              </label>
              <label class="relay-list__flag">
                <input
                  type="checkbox"
                  checked={entry.write}
                  onChange={(e) =>
                    update(index, {
                      write: (e.target as HTMLInputElement).checked,
                    })}
                />
                Write
              </label>
              <IconButton
                label={`Remove ${entry.url}`}
                icon={<X size={18} />}
                onClick={() =>
                  setDraft(draft.filter((_, i) =>
                    i !== index
                  ))}
              />
            </span>
          </div>
        ))}
        {draft.some((e) => !e.read && !e.write) && (
          <p class="muted">
            A relay used neither for reading nor writing is left out when you
            save.
          </p>
        )}
        {draft.length > 0 && !hasWrite && (
          <p class="form-error">
            With no write relay, other clients do not know where to find your
            notes.
          </p>
        )}
      </div>

      <div class="field">
        <label class="field__label" for="relay-add">Add a relay</label>
        <div class="settings-list__row">
          <input
            id="relay-add"
            class="field__input mono"
            type="text"
            inputMode="url"
            spellcheck={false}
            placeholder="wss://relay.example.com/"
            value={adding}
            onInput={(e) => {
              setAdding((e.target as HTMLInputElement).value);
              setAddError(undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitAdd(e);
            }}
          />
          <Button
            variant="secondary"
            icon={<Plus size={16} />}
            onClick={submitAdd}
          >
            Add
          </Button>
        </div>
        {addError && <p class="form-error">{addError}</p>}
      </div>

      {nodeRelay && !nodeEntry?.write && (
        <div class="relay-suggestion">
          <div>
            <strong>This node</strong> <span class="mono">{nodeRelay}</span>
            <p class="muted">
              Name this node as a write relay, so that outbox clients find your
              notes here.
            </p>
          </div>
          <Button
            variant="secondary"
            icon={<Plus size={16} />}
            onClick={() => addRelay(nodeRelay, { read: true, write: true })}
          >
            {nodeEntry ? "Use for writing" : "Add this node"}
          </Button>
        </div>
      )}

      {suggestions.length > 0 && (
        <div class="settings-list">
          <span class="field__label">Where your events were seen</span>
          <p class="muted">
            The node received your events from these relays, but your list does
            not name them as write relays.
          </p>
          {suggestions.map((relay) => (
            <div class="relay-suggestion" key={relay.url}>
              <div>
                <span class="mono">{relay.url}</span>{" "}
                <small class="muted">
                  {formatCount(relay.events)}{" "}
                  {relay.events === 1 ? "event" : "events"}
                </small>
                <Unreachable url={relay.url} unreachable={unreachable} />
              </div>
              <Button
                variant="ghost"
                icon={<Plus size={16} />}
                onClick={() =>
                  addRelay(relay.url, { read: false, write: true })}
              >
                Add as write relay
              </Button>
            </div>
          ))}
        </div>
      )}

      {popular.length > 0 && (
        <div class="settings-list">
          <span class="field__label">Popular in your network</span>
          <p class="muted">
            The relays the people in your network write to, those you follow
            directly first. Their clients look for notes there too.
          </p>
          {popular.map((relay) => (
            <div class="relay-suggestion" key={relay.url}>
              <div>
                <span class="mono">{relay.url}</span>{" "}
                <small class="muted">
                  {relay.follows > 0 && (
                    <>
                      {formatCount(relay.follows)}{" "}
                      {relay.follows === 1 ? "person" : "people"} you follow
                      {" · "}
                    </>
                  )}
                  {formatCount(relay.network)} in your network
                </small>
                <Unreachable url={relay.url} unreachable={unreachable} />
              </div>
              <Button
                variant="ghost"
                icon={<Plus size={16} />}
                onClick={() =>
                  addRelay(relay.url, { read: false, write: true })}
              >
                Add as write relay
              </Button>
            </div>
          ))}
        </div>
      )}

      {failure && <p class="form-error" role="alert">{failure}</p>}

      <div class="settings-actions">
        {changedElsewhere
          ? (
            <Button
              variant="secondary"
              icon={<RotateCcw size={16} />}
              onClick={reload}
            >
              Reload relay list
            </Button>
          )
          : (
            <Button
              variant="ghost"
              disabled={!dirty || saving}
              onClick={() => {
                setDraft(saved);
                setFailure(undefined);
              }}
            >
              Discard changes
            </Button>
          )}
        <Button
          variant="primary"
          type="submit"
          disabled={!dirty || changedElsewhere ||
            !draft.some((e) => e.read || e.write)}
          loading={saving}
        >
          Publish relay list
        </Button>
      </div>
    </form>
  );
}

/** A note on a suggested relay that the node currently fails to reach. */
function Unreachable(
  { url, unreachable }: {
    url: string;
    unreachable: ReadonlyMap<string, string | undefined>;
  },
) {
  if (!unreachable.has(url)) return null;
  const error = unreachable.get(url);
  return (
    <p class="form-note">
      This node cannot reach it at the moment{error ? ` (${error})` : ""}.
    </p>
  );
}
