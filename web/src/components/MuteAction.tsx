/**
 * Muting and unmuting a person as the signed-in viewer, who can sign (a key
 * in the browser, an extension or a signer app): {@link useMuteAction} holds
 * the state and the confirmation dialog, so that any control can start it.
 * The profile's "⋯" menu does (`ProfileHeader.tsx`). Both directions ask
 * first, in a dialog; errors are shown in the dialog, so they are readable on
 * a phone. Muting edits the viewer's public NIP-51 mute list
 * (`lib/mutes.ts`); for the node's owner the dialog says that the node stops
 * keeping the person's events.
 *
 * Contract: `docs/ARCHITECTURE.md`, "Web client" ("Muting").
 *
 * @module
 */
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import { loadViewerMutes, muteState, setMute } from "../lib/mutes.ts";
import { isOwner } from "../lib/node.ts";
import { canSign, session } from "../lib/session.ts";
import { Button } from "./Button.tsx";
import { Modal } from "./Modal.tsx";
import { toast } from "./Toast.tsx";

/** What {@link useMuteAction} gives its control. */
export interface MuteAction {
  /** Whether the viewer can mute this person (can sign, not themselves). */
  available: boolean;
  /** Whether the viewer mutes them; `undefined` while not loaded. */
  muted: boolean | undefined;
  /** Why the viewer's mute list could not be read, if it could not. */
  loadError: string | undefined;
  /**
   * Open the confirmation; when the list could not be read, read it again
   * instead (it is never guessed).
   */
  open: () => void;
  /** The confirmation dialog; render it once, anywhere. */
  dialog: ComponentChildren;
}

/** The state and the confirmation dialog of muting `pubkey`. */
export function useMuteAction(pubkey: string, name: string): MuteAction {
  const viewer = canSign.value ? session.value?.pubkey ?? null : null;
  const muted = muteState(viewer, pubkey);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!viewer) return;
    setLoadError(undefined);
    loadViewerMutes(viewer).catch((reason) =>
      setLoadError(reason instanceof Error ? reason.message : String(reason))
    );
  }, [viewer, attempt]);

  const available = viewer !== null && viewer !== pubkey;

  const open = () => {
    if (!available) return;
    if (muted === undefined) {
      // The list did not load: try again rather than guess.
      if (loadError !== undefined) setAttempt((n) => n + 1);
      return;
    }
    setError(undefined);
    setAsking(true);
  };

  const confirm = async () => {
    if (muted === undefined || busy) return;
    const next = !muted;
    setBusy(true);
    setError(undefined);
    try {
      await setMute(pubkey, next);
      setAsking(false);
      toast(
        next ? `${name} is muted.` : `${name} is no longer muted.`,
        "success",
      );
    } catch (reason) {
      setError(explainRefusal(reason));
    } finally {
      setBusy(false);
    }
  };

  const owner = isOwner.value;
  const dialog = available && (
    <Modal
      open={asking}
      onClose={() => !busy && setAsking(false)}
      title={muted ? `Unmute ${name}?` : `Mute ${name}?`}
      size="sm"
    >
      <p class="muted">
        {muted
          ? `${name} is taken off your public mute list, and their notes show in your feeds again.`
          : `${name} is added to your public mute list (NIP-51), which other apps can see and use too. Their notes are hidden from your feeds.`}
      </p>
      {owner && (
        <p class="muted">
          {muted
            ? "You own this node: it will keep their events again if they are within its range."
            : "You own this node: it stops fetching their events and refuses new ones from them."}
        </p>
      )}
      {loadError && (
        <p class="form-error" role="alert">
          Your mute list could not be read: {loadError}
        </p>
      )}
      {error && <p class="form-error" role="alert">{error}</p>}
      <div class="note-item__confirm">
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => setAsking(false)}
        >
          Cancel
        </Button>
        <Button
          variant={muted ? "primary" : "danger"}
          loading={busy}
          disabled={muted === undefined}
          onClick={confirm}
        >
          {muted ? "Unmute" : "Mute"}
        </Button>
      </div>
    </Modal>
  );

  return { available, muted, loadError, open, dialog };
}
