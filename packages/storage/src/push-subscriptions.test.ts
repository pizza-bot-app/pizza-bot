import { describe, expect, it, vi } from "vitest";
import { openAppDatabase } from "./app-db.js";

const subscription = {
  endpoint: "https://push.example.test/send/abc",
  p256dh: "p256dh-key",
  auth: "auth-secret",
  origin: "https://pizza.example.test",
};

describe("PushSubscriptionStore", () => {
  it("defaults both alerts on and keeps preferences across re-subscription", () => {
    const app = openAppDatabase(":memory:");
    const created = app.pushSubscriptions.upsert(subscription);
    expect(created).toMatchObject({ notifyOnUnread: true, notifyOnActionRequired: true });

    app.pushSubscriptions.updatePreferences(subscription.endpoint, { notifyOnUnread: false });
    const renewed = app.pushSubscriptions.upsert({ ...subscription, auth: "rotated" });
    expect(renewed).toMatchObject({
      auth: "rotated",
      notifyOnUnread: false,
      notifyOnActionRequired: true,
    });
    expect(app.pushSubscriptions.list()).toHaveLength(1);
    app.close();
  });

  it("reports unknown endpoints instead of creating them", () => {
    const app = openAppDatabase(":memory:");
    expect(
      app.pushSubscriptions.updatePreferences("https://push.example.test/missing", {
        notifyOnUnread: false,
      }),
    ).toBeUndefined();
    expect(app.pushSubscriptions.delete("https://push.example.test/missing")).toBe(false);
    app.pushSubscriptions.upsert(subscription);
    expect(app.pushSubscriptions.delete(subscription.endpoint)).toBe(true);
    expect(app.pushSubscriptions.list()).toEqual([]);
    app.close();
  });

  it("generates the VAPID key pair once", () => {
    const app = openAppDatabase(":memory:");
    const generate = vi.fn(() => ({ publicKey: "pub", privateKey: "priv" }));
    expect(app.pushSubscriptions.vapidKeys(generate)).toEqual({ publicKey: "pub", privateKey: "priv" });
    expect(app.pushSubscriptions.vapidKeys(generate)).toEqual({ publicKey: "pub", privateKey: "priv" });
    expect(generate).toHaveBeenCalledOnce();
    app.close();
  });
});
