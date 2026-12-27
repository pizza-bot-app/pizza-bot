import { L } from "@/lexicon";
import type { PushNotifications, PushPreferenceKey } from "@/push-notifications";

const STATUS_HINTS: Partial<Record<PushNotifications["status"], string>> = {
  "install-required": L.pushInstallHint,
  insecure: L.pushInsecureHint,
  denied: L.pushDeniedHint,
};

export function PushNotificationSettings({ push }: { push: PushNotifications }) {
  const on = push.status === "on";
  const canEnable = push.status === "off";
  const preferenceRows: { key: PushPreferenceKey; label: string; hint: string }[] = [
    { key: "notifyOnUnread", label: L.notifyOnUnreadLabel, hint: L.notifyOnUnreadHint },
    {
      key: "notifyOnActionRequired",
      label: L.notifyOnActionRequiredLabel,
      hint: L.notifyOnActionRequiredHint,
    },
  ];

  return (
    <section className="settings-group settings-stack">
      <h2 className="settings-group-title">{L.notificationsTitle}</h2>
      <div className="settings-row settings-row-adaptive">
        <div className="settings-row-text">
          <div className="settings-row-label">{L.pushDeviceLabel}</div>
          <div className="settings-row-hint">{STATUS_HINTS[push.status] ?? L.pushDeviceHint}</div>
        </div>
        <div className="settings-limit-control">
          {on && (
            <button type="button" className="btn-secondary" onClick={push.sendTest}>
              {L.pushSendTest}
            </button>
          )}
          {(on || canEnable) && (
            <button
              type="button"
              className="btn-secondary"
              disabled={push.busy}
              onClick={on ? push.disable : push.enable}
            >
              {on ? L.pushDisable : L.pushEnable}
            </button>
          )}
        </div>
      </div>
      {on &&
        preferenceRows.map(({ key, label, hint }) => (
          <div className="settings-row" key={key}>
            <div className="settings-row-text">
              <div className="settings-row-label">{label}</div>
              <div className="settings-row-hint">{hint}</div>
            </div>
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={push.preferences[key]}
              aria-label={label}
              onClick={() => push.setPreference(key, !push.preferences[key])}
            />
          </div>
        ))}
    </section>
  );
}
