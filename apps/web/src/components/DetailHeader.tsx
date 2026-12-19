import type { ReactNode } from "react";
import { ChevronLeft } from "lucide-react";

export interface DetailHeaderProps {
  title: string;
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
  title,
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
      <button
        type="button"
        className="chat-header-back"
        onClick={onBack}
        aria-label={backLabel}
      >
        <ChevronLeft size={22} />
      </button>
      <div className="chat-header-text">
        <div className="chat-header-title">
          <span className="chat-header-title-label">{title}</span>
        </div>
      </div>
      {actions && <div className="chat-header-actions">{actions}</div>}
    </header>
  );
}
