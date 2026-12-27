import type { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { DetailHeader } from "./DetailHeader.js";

/** Placeholder for prose whose length is unknown until it loads. */
export function SkeletonLines({ count = 3 }: { count?: number }) {
  return (
    <span className="skeleton-lines">
      {Array.from({ length: count }, (_, index) => (
        <span
          key={index}
          className={`skeleton-block skeleton-line${index === count - 1 ? " short" : ""}`}
        />
      ))}
    </span>
  );
}

/**
 * Editor chrome for a resource whose form values are still loading. The title
 * and enablement come from the list row, so only the fields shimmer — and the
 * title matches the real editor's so nothing rewrites when the values land.
 */
export function ResourceEditorSkeleton({
  sectionLabel,
  title,
  onCancel,
  children,
  loadError,
}: {
  sectionLabel: string;
  title: string;
  onCancel: () => void;
  children?: ReactNode;
  /** Replaces the placeholders once the load has failed. */
  loadError?: ReactNode;
}) {
  return (
    <div className="resource-editor">
      <DetailHeader
        inline
        backLabel={sectionLabel}
        onBack={onCancel}
      />
      <header className="resource-editor-head">
        <h2 className="resource-editor-title">{title}</h2>
      </header>
      {loadError ? (
        <div className="resource-editor-body">{loadError}</div>
      ) : (
        <div className="resource-editor-body" aria-busy="true" aria-label={`Loading ${title}`}>
          {children}
          <SkeletonField />
          <SkeletonField height="medium" />
          <SkeletonField height="tall" />
        </div>
      )}
    </div>
  );
}

/** Shown in place of an editor's fields when the resource could not be loaded. */
export function EditorLoadError({ noun, onRetry }: { noun: string; onRetry: () => void }) {
  return (
    <div className="mcp-load-error" role="alert">
      <AlertTriangle size={16} />
      <span className="mcp-load-error-copy">Couldn’t load this {noun} for editing.</span>
      <button type="button" className="btn-secondary" onClick={onRetry}>
        <RefreshCw size={14} /> Retry
      </button>
    </div>
  );
}

function SkeletonField({ height }: { height?: "medium" | "tall" }) {
  return (
    <div className="field">
      <span className="skeleton-block skeleton-field-label" />
      <span className={`skeleton-block skeleton-field-input${height ? ` ${height}` : ""}`} />
    </div>
  );
}
