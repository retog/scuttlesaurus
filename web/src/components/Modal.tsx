/**
 * A modal dialog on top of the native `<dialog>` element (focus trap, Esc).
 *
 * @module
 */
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { X } from "lucide-preact";
import { IconButton } from "./Button.tsx";
import { SignerStatus } from "./SignerStatus.tsx";

/** Props of {@link Modal}. */
export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children?: ComponentChildren;
  /** Wider layout for editors. */
  size?: "sm" | "md";
  /**
   * Whether a tap on the backdrop closes the dialog (default true). Editors
   * pass false: on a phone a stray tap beside the panel is too easy.
   */
  closeOnBackdrop?: boolean;
}

/**
 * Dialog with a title and close button; closes on Esc and on a backdrop tap
 * that both starts and ends on the backdrop (a drag out of the panel, e.g.
 * while selecting text or swiping the keyboard, does not count).
 */
export function Modal(
  { open, onClose, title, children, size = "md", closeOnBackdrop = true }:
    ModalProps,
) {
  const ref = useRef<HTMLDialogElement>(null);
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      class={`modal modal--${size}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        downOnBackdrop.current = event.target === ref.current;
      }}
      onClick={(event) => {
        const fromBackdrop = downOnBackdrop.current;
        downOnBackdrop.current = false;
        if (closeOnBackdrop && fromBackdrop && event.target === ref.current) {
          onClose();
        }
      }}
    >
      {open && (
        <div class="modal__panel" tabIndex={-1} autofocus>
          <header class="modal__header">
            <h2 class="modal__title">{title}</h2>
            <IconButton
              label="Close"
              icon={<X size={18} />}
              onClick={onClose}
            />
          </header>
          <div class="modal__body">{children}</div>
          <SignerStatus where="modal" />
        </div>
      )}
    </dialog>
  );
}
