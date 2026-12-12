/**
 * The share button of a note or an article. It opens a dialog with the two
 * ways to pass the entity on (`lib/share_links.ts`): its Nostr identifier,
 * for any Nostr client, and its address on this node. Where the device can
 * share (Web Share API), a button hands the address to another app.
 *
 * @module
 */
import { Share2 } from "lucide-preact";
import { useState } from "preact/hooks";
import { BASE } from "../lib/base_path.ts";
import { status } from "../lib/node.ts";
import { type Shareable, shareLinks } from "../lib/share_links.ts";
import { Button, IconButton } from "./Button.tsx";
import { CopyField } from "./CopyField.tsx";
import { Modal } from "./Modal.tsx";

/** Props of {@link ShareButton}. */
export interface ShareButtonProps {
  target: Shareable;
  /** Title passed to the device's share sheet (an article's title). */
  title?: string;
  size?: "sm" | "md";
}

/** A share button and its dialog. */
export function ShareButton({ target, title, size = "sm" }: ShareButtonProps) {
  const [open, setOpen] = useState(false);
  const what = target.type === "note" ? "note" : "article";
  const links = open
    ? shareLinks(
      target,
      globalThis.location.origin,
      BASE,
      status.value?.relayUrl,
    )
    : undefined;
  const canShare = typeof navigator !== "undefined" &&
    typeof navigator.share === "function";
  return (
    <>
      <IconButton
        label={`Share this ${what}`}
        size={size}
        icon={<Share2 size={size === "sm" ? 17 : 18} aria-hidden="true" />}
        onClick={() => setOpen(true)}
      />
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={`Share this ${what}`}
        size="sm"
      >
        {links && (
          <div class="share-dialog">
            <CopyField
              label="Link on this node"
              value={links.url}
              hint={`Opens the ${what} here, on this Scuttlesaurus node.`}
            />
            <CopyField
              label="Nostr ID"
              value={links.uri}
              hint={`Identifies the ${what} itself; any Nostr client can open it.`}
            />
            {canShare && (
              <Button
                variant="primary"
                icon={<Share2 size={16} />}
                onClick={() => {
                  navigator.share({ title, url: links.url }).catch(() => {
                    // cancelled by the person, or not allowed: nothing to do
                  });
                }}
              >
                Share with an app…
              </Button>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
