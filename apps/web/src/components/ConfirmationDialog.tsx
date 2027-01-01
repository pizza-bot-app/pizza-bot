import { useRef } from "react";
import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";

export interface ConfirmationDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  destructive?: boolean;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmationDialog({
  title,
  message,
  confirmLabel,
  destructive = false,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: ConfirmationDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="sidebar-modal-backdrop" />
        <DialogPrimitive.Content
          className="sidebar-modal"
          aria-busy={busy}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelRef.current?.focus();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || busy) return;
            if (event.target instanceof HTMLElement && event.target.closest(".sidebar-modal-close")) return;
            event.preventDefault();
            event.stopPropagation();
            onConfirm();
          }}
        >
          <div className="sidebar-modal-head">
            <DialogPrimitive.Title className="sidebar-modal-title">
              {title}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close asChild>
              <button
                type="button"
                className="sidebar-modal-close"
                aria-label="Close"
                disabled={busy}
              >
                <X size={15} />
              </button>
            </DialogPrimitive.Close>
          </div>
          <DialogPrimitive.Description className="sidebar-modal-body">
            {message}
          </DialogPrimitive.Description>
          {error && (
            <div className="sidebar-modal-error" role="alert">
              {error}
            </div>
          )}
          <div className="sidebar-modal-actions">
            <DialogPrimitive.Close asChild>
              <button ref={cancelRef} type="button" className="sidebar-modal-btn" disabled={busy}>
                Cancel
              </button>
            </DialogPrimitive.Close>
            <button
              type="button"
              className={`sidebar-modal-btn${destructive ? " danger" : " primary"}`}
              disabled={busy}
              onClick={onConfirm}
            >
              {busy ? `${confirmLabel}…` : confirmLabel}
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
