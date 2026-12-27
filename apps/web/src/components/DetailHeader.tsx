import type { ReactNode } from "react";
import { ChevronLeft } from "lucide-react";

export interface DetailHeaderProps {
  /** Destination shown beside the back chevron (e.g. "Inbox", "Todos", "Schedules"). */
  backLabel: string;
  onBack: () => void;
  actions?: ReactNode;
  /** Hide on desktop where list and detail sit side by side. */
  mobileOnly?: boolean;
  /** Render sticky inside a padded scroll container rather than pinned above it. */
  inline?: boolean;
  className?: string;
}

export function DetailHeader({
  backLabel,
  onBack,
  actions,
  mobileOnly = true,
  inline = false,
  className,
}: DetailHeaderProps) {
  return (
    <header
      className={`chat-header detail-header${mobileOnly ? " detail-header-mobile" : ""}${
        inline ? " detail-header-inline" : ""
      }${className ? ` ${className}` : ""}`}
    >
      <button type="button" className="detail-header-back" onClick={onBack}>
        <ChevronLeft size={20} aria-hidden="true" />
        <span>{backLabel}</span>
      </button>
      {actions && <div className="chat-header-actions">{actions}</div>}
    </header>
  );
}
