/**
 * The mute button of a profile: "Mute" / "Muted" for the signed-in person,
 * who can sign (a key in the browser, an extension or a signer app). Both
 * directions ask first, in a dialog; errors are shown in the dialog, not only
 * in a tooltip, so they are readable on a phone. Muting edits the viewer's
 * public NIP-51 mute list (`lib/mutes.ts`); for the node's owner the dialog
 * says that the node stops keeping the person's events.
 *
 * Contract: `docs/ARCHITECTURE.md`, "Web client" ("Muting").
 *
 * @module
 */
import { Volume2, VolumeX } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { explainRefusal } from "../lib/actions.ts";
import { loadViewerMutes, muteState, setMute } from "../lib/mutes.ts";
import { isOwner } from "../lib/node.ts";
import { canSign, session } from "../lib/session.ts";
import { Button } from "./Button.tsx";
import { Modal } from "./Modal.tsx";
import { toast } from "./Toast.tsx";

/** Props of {@link MuteButton}. */
export interface MuteButtonProps {
  /** Hex pubkey of the person. */
  pubkey: string;
  /** How the person is named in the dialog and the toast. */
  name: string;
}

/** Mute or unmute a person; nothing for people who cannot sign. */
export function MuteButton({ pubkey, name }: MuteButtonProps) {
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

  if (!viewer || viewer === pubkey) return null;

  const open = () => {
    if (muted === undefined) {
      // The list did not load: try again rather than guess.
      setAttempt((n) => n + 1);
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
  return (
    <>
      <Button
        class={`mute-button${muted ? " mute-button--on" : ""}`}
        variant="secondary"
        icon={muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
        loading={muted === undefined && !loadError}
        onClick={open}
        title={loadError
          ? "Your mute list could not be read. Tap to try again."
          : muted
          ? `Unmute ${name}`
          : `Mute ${name}`}
      >
        {muted ? "Muted" : "Mute"}
      </Button>
      {loadError && (
        <p class="form-error mute-button__error" role="alert">
          Your mute list could not be read: {loadError}. Tap Mute to try again.
        </p>
      )}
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
            onClick={confirm}
          >
            {muted ? "Unmute" : "Mute"}
          </Button>
        </div>
      </Modal>
    </>
  );
}
