import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PushNotifications } from "@/push-notifications";
import { PushNotificationSettings } from "./PushNotificationSettings.js";

function render(overrides: Partial<PushNotifications>): string {
  return renderToStaticMarkup(
    <PushNotificationSettings
      push={{
        status: "off",
        preferences: { notifyOnUnread: true, notifyOnActionRequired: false },
        busy: false,
        enable: vi.fn(),
        disable: vi.fn(),
        setPreference: vi.fn(),
        sendTest: vi.fn(),
        ...overrides,
      }}
    />,
  );
}

describe("PushNotificationSettings", () => {
  it("offers to turn push on without showing preferences yet", () => {
    const html = render({ status: "off" });
    expect(html).toContain("Turn on");
    expect(html).not.toContain('role="switch"');
  });

  it("shows both preferences and a test button once on", () => {
    const html = render({ status: "on" });
    expect(html).toContain("Turn off");
    expect(html).toContain("Send test");
    expect(html.match(/role="switch"/g)).toHaveLength(2);
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="Unread results"/);
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="Action required"/);
  });

  it("explains how to install on iOS instead of offering a button", () => {
    const html = render({ status: "install-required" });
    expect(html).toContain("Add to Home Screen");
    expect(html).not.toContain("Turn on");
  });
});
