import { AlertTriangle, RotateCw } from "lucide-react";
import { PROTOCOL_VERSION } from "@pizza-bot/core";
import type { StatusInfo } from "@/api-client";

/** Shown until the page and the server speak the same protocol; reloading fixes a page left open across an upgrade. */
export function VersionMismatchBanner({ status }: { status?: StatusInfo }) {
  if (!status || status.protocolVersion === PROTOCOL_VERSION) return null;
  return (
    <div className="run-error" role="alert">
      <AlertTriangle size={16} className="run-error-icon" />
      <div className="run-error-body">
        <p className="run-error-text">This app and the Pizza Bot server are different versions, so messages may fail.</p>
        <p className="run-error-hint">Reload the page. If this stays, upgrade the older of the two.</p>
      </div>
      <button type="button" className="btn-secondary run-error-retry" onClick={() => window.location.reload()}>
        <RotateCw size={14} />
        Reload
      </button>
    </div>
  );
}
