import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { ModuleHeader } from "./ModuleHeader.js";
import { DetailHeader } from "./DetailHeader.js";
import { MasterDetailLayout } from "./MasterDetailLayout.js";
import { useIsMobile } from "../use-is-mobile.js";
import { popsOnReselect, useTabReselect } from "../use-tab-reselect.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { useAppToast } from "./AppToast.js";

export type ResourceSelection =
  | { mode: "view"; id: string }
  | { mode: "edit"; id: string }
  | { mode: "new" }
  | null;

export interface ConfirmActionOptions {
  title: string;
  confirmLabel: string;
  destructive?: boolean;
  preserveSelection?: boolean;
  /** Toast shown on success; `null` suppresses it. Defaults to `"<confirmLabel> complete"`. */
  successMessage?: string | null;
}

export interface ResourceDetailArgs<T> {
  selection: ResourceSelection;
  selected: T | null;
  setSelection: (next: ResourceSelection) => void;
  confirmAction: (
    message: string,
    action: () => Promise<unknown>,
    options: ConfirmActionOptions,
  ) => Promise<void>;
}

interface PendingConfirmation {
  title: string;
  message: string;
  confirmLabel: string;
  destructive: boolean;
  preserveSelection: boolean;
  successMessage: string | null;
  action: () => Promise<unknown>;
  resolve: () => void;
}

export interface ResourceModuleProps<T> {
  items: T[];
  getId: (item: T) => string;
  /** Opens on this item instead of the first one. */
  focusId?: string;
  /** Opens on the new-item editor; wins over `focusId`. */
  startNew?: boolean;
  icon: ReactNode;
  emptyIcon: ReactNode;
  title: string;
  /** Override the count badge in the header when it differs from `items.length`. */
  headerCount?: number;
  /** Section name used in mobile back-button labels; defaults to `title`. */
  backSectionLabel?: string;
  subHeader?: ReactNode;
  newLabel: string;
  emptyText: ReactNode;
  canCreate?: boolean;
  renderHeaderActions?: (args: { setSelection: (next: ResourceSelection) => void }) => ReactNode;
  moduleClassName?: string;
  renderList: (args: { selectedId: string | null; onSelect: (id: string) => void }) => ReactNode;
  renderDetail: (args: ResourceDetailArgs<T>) => ReactNode;
}

export function initialResourceSelection<T>(
  selection: ResourceSelection,
  items: T[],
  getId: (item: T) => string,
  isMobile: boolean,
): ResourceSelection {
  if (selection !== null || isMobile || items.length === 0) return selection;
  return { mode: "view", id: getId(items[0]!) };
}

export function ResourceModule<T>({
  items,
  getId,
  focusId,
  startNew = false,
  icon,
  emptyIcon,
  title,
  headerCount,
  backSectionLabel,
  subHeader,
  newLabel,
  emptyText,
  canCreate = true,
  renderHeaderActions,
  moduleClassName = "resource-module",
  renderList,
  renderDetail,
}: ResourceModuleProps<T>) {
  const notify = useAppToast();
  const [selection, setSelection] = useState<ResourceSelection>(
    startNew ? { mode: "new" } : focusId ? { mode: "view", id: focusId } : null,
  );
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmationError, setConfirmationError] = useState<string | null>(null);
  const confirmationInFlight = useRef(false);
  const isMobile = useIsMobile();

  useTabReselect(() => {
    if (isMobile && popsOnReselect(selection)) setSelection(null);
  });

  useEffect(() => {
    const initial = initialResourceSelection(selection, items, getId, isMobile);
    if (initial !== selection) setSelection(initial);
  }, [items, selection, getId, isMobile]);

  const selectedId =
    selection?.mode === "view" || selection?.mode === "edit" ? selection.id : null;
  const selected = items.find((item) => getId(item) === selectedId) ?? null;
  const detailOpen = selection?.mode === "new" || selected !== null;
  const viewing = selection?.mode === "view" && selected !== null;

  const confirmAction = (
    message: string,
    action: () => Promise<unknown>,
    options: ConfirmActionOptions,
  ): Promise<void> => {
    setConfirmationError(null);
    return new Promise((resolve) => {
      setConfirmation({
        title: options.title,
        message,
        confirmLabel: options.confirmLabel,
        destructive: options.destructive ?? false,
        preserveSelection: options.preserveSelection ?? false,
        successMessage:
          options.successMessage === undefined
            ? `${options.confirmLabel} complete`
            : options.successMessage,
        action,
        resolve,
      });
    });
  };

  const detail = renderDetail({ selection, selected, setSelection, confirmAction });

  const cancelConfirmation = () => {
    if (confirming) return;
    confirmation?.resolve();
    setConfirmation(null);
    setConfirmationError(null);
  };

  const runConfirmedAction = async () => {
    if (!confirmation || confirmationInFlight.current) return;
    confirmationInFlight.current = true;
    setConfirming(true);
    setConfirmationError(null);
    try {
      await confirmation.action();
      if (!confirmation.preserveSelection) setSelection(null);
      confirmation.resolve();
      if (confirmation.successMessage !== null) {
        notify({ title: confirmation.successMessage, tone: "success" });
      }
      setConfirmation(null);
    } catch (cause) {
      setConfirmationError(
        cause instanceof Error ? cause.message : "The action could not be completed.",
      );
    } finally {
      confirmationInFlight.current = false;
      setConfirming(false);
    }
  };

  return (
    <>
      <MasterDetailLayout
        className={moduleClassName}
        detailOpen={detailOpen}
        canSwipeBack={viewing}
        onBack={() => setSelection(null)}
        header={
          <ModuleHeader icon={icon} title={title} count={headerCount ?? items.length}>
            <span className="module-header-spacer" />
            {renderHeaderActions?.({ setSelection })}
            {canCreate && (
              <button type="button" className="btn-primary" onClick={() => setSelection({ mode: "new" })}>
                <Plus size={15} /> {newLabel}
              </button>
            )}
          </ModuleHeader>
        }
        subHeader={subHeader}
        list={renderList({ selectedId, onSelect: (id) => setSelection({ mode: "view", id }) })}
        mobileHeader={
          viewing ? (
            <DetailHeader
              backLabel={backSectionLabel ?? title}
              onBack={() => setSelection(null)}
            />
          ) : undefined
        }
        detail={
          <>
            {detail}
            {!detailOpen && (
              <div className="module-detail-empty">
                {emptyIcon}
                <p>{emptyText}</p>
              </div>
            )}
          </>
        }
      />
      {confirmation && (
        <ConfirmationDialog
          title={confirmation.title}
          message={confirmation.message}
          confirmLabel={confirmation.confirmLabel}
          destructive={confirmation.destructive}
          busy={confirming}
          error={confirmationError}
          onCancel={cancelConfirmation}
          onConfirm={() => void runConfirmedAction()}
        />
      )}
    </>
  );
}
