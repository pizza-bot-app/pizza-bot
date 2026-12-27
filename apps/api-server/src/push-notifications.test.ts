import { afterEach, describe, expect, it, vi } from "vitest";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import { PushNotifier, vapidSubjectFor, type PushSend, type VapidHeaders } from "./push-notifications.js";

const keys = () => ({ publicKey: "public-key", privateKey: "private-key" });
const vapidHeaders = vi.fn<VapidHeaders>((audience, subject) => ({ Authorization: `vapid ${audience} ${subject}` }));

function subscribe(app: AppDatabase, id: string, prefs: { notifyOnUnread?: boolean; notifyOnActionRequired?: boolean } = {}) {
  return app.pushSubscriptions.upsert({
    endpoint: `https://push.example.test/${id}`,
    p256dh: "p256dh",
    auth: "auth",
    origin: "https://pizza.example.test",
    ...prefs,
  });
}

function append(app: AppDatabase, eventId: string, outcome: "success" | "interrupted" | "message" | "cancelled") {
  app.threadActivity.append({
    eventId,
    threadId: "thread-1",
    runId: eventId,
    outcome,
    threadTitle: "Quarterly report",
  });
}

describe("PushNotifier", () => {
  let app: AppDatabase;
  afterEach(() => app?.close());

  it("routes each activity to the devices whose matching preference is on", async () => {
    app = openAppDatabase(":memory:");
    subscribe(app, "everything");
    subscribe(app, "action-only", { notifyOnUnread: false });
    subscribe(app, "unread-only", { notifyOnActionRequired: false });
    const send = vi.fn<PushSend>(async () => undefined);
    const notifier = new PushNotifier({
      subscriptions: app.pushSubscriptions,
      activity: app.threadActivity,
      send,
      generateKeys: keys,
      vapidHeaders,
    });
    notifier.start();

    append(app, "run-1", "success");
    append(app, "run-2", "interrupted");
    append(app, "msg-1", "message");
    append(app, "run-3", "cancelled");
    await notifier.stop();

    const delivered = send.mock.calls.map(([subscription, payload]) => [
      subscription.endpoint.split("/").pop(),
      (JSON.parse(payload) as { notification: { title: string } }).notification.title,
    ]);
    expect(delivered).toEqual(
      expect.arrayContaining([
        ["everything", "Run finished"],
        ["unread-only", "Run finished"],
        ["everything", "Action required"],
        ["action-only", "Action required"],
        ["everything", "New message"],
        ["action-only", "New message"],
      ]),
    );
    expect(delivered).toHaveLength(6);

    const [, payload, options] = send.mock.calls.find(([, p]) => p.includes("Action required"))!;
    expect(JSON.parse(payload)).toEqual({
      web_push: 8030,
      notification: {
        title: "Action required",
        body: "Quarterly report is waiting for your input.",
        navigate: "https://pizza.example.test/?thread=thread-1",
        tag: "thread:thread-1",
        renotify: true,
        icon: "https://pizza.example.test/icons/icon-192.png",
        badge: "https://pizza.example.test/icons/badge-96.png",
        data: { threadId: "thread-1" },
      },
    });
    expect(options).toMatchObject({
      urgency: "high",
      headers: { Authorization: "vapid https://push.example.test https://pizza.example.test" },
    });
    expect(options.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("forgets subscriptions the push service reports gone and keeps the rest", async () => {
    app = openAppDatabase(":memory:");
    subscribe(app, "gone");
    subscribe(app, "flaky");
    const send = vi.fn<PushSend>(async (subscription) => {
      throw Object.assign(new Error("push failed"), {
        statusCode: subscription.endpoint.endsWith("gone") ? 410 : 500,
      });
    });
    const notifier = new PushNotifier({
      subscriptions: app.pushSubscriptions,
      activity: app.threadActivity,
      send,
      generateKeys: keys,
      vapidHeaders,
    });
    notifier.start();
    append(app, "run-1", "success");
    await notifier.stop();

    expect(app.pushSubscriptions.list().map((s) => s.endpoint)).toEqual(["https://push.example.test/flaky"]);
  });

  it("keeps delivering to other devices when one stored origin is not a URL", async () => {
    app = openAppDatabase(":memory:");
    app.pushSubscriptions.upsert({
      endpoint: "https://push.example.test/broken",
      p256dh: "p256dh",
      auth: "auth",
      origin: "null",
    });
    subscribe(app, "healthy");
    const send = vi.fn<PushSend>(async () => undefined);
    const notifier = new PushNotifier({
      subscriptions: app.pushSubscriptions,
      activity: app.threadActivity,
      send,
      generateKeys: keys,
      vapidHeaders,
    });
    notifier.start();
    append(app, "run-1", "success");
    await notifier.stop();
    expect(send.mock.calls.map(([s]) => s.endpoint)).toEqual(["https://push.example.test/healthy"]);
  });

  it("stops listening once stopped", async () => {
    app = openAppDatabase(":memory:");
    subscribe(app, "device");
    const send = vi.fn<PushSend>(async () => undefined);
    const notifier = new PushNotifier({
      subscriptions: app.pushSubscriptions,
      activity: app.threadActivity,
      send,
      generateKeys: keys,
      vapidHeaders,
    });
    notifier.start();
    await notifier.stop();
    append(app, "run-1", "success");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("PushNotifier tokens and badge", () => {
  let app: AppDatabase;
  afterEach(() => app?.close());

  it("reuses one VAPID token per push service for hours instead of signing every request", async () => {
    app = openAppDatabase(":memory:");
    subscribe(app, "a");
    subscribe(app, "b");
    let now = Date.parse("2026-12-19T12:00:00.000Z");
    const minted = vi.fn<VapidHeaders>((_audience, _subject, _pub, _priv, _enc, expiration) => ({
      Authorization: `vapid exp=${expiration}`,
    }));
    const notifier = new PushNotifier({
      subscriptions: app.pushSubscriptions,
      activity: app.threadActivity,
      send: vi.fn<PushSend>(async () => undefined),
      generateKeys: keys,
      vapidHeaders: minted,
      now: () => now,
    });
    const notification = { kind: "run-complete" as const, threadId: "t", threadTitle: "T" };
    await notifier.notify(notification);
    now += 60 * 60 * 1000;
    await notifier.notify(notification);
    expect(minted).toHaveBeenCalledOnce();
    // Expiry stays inside Apple's one-day ceiling.
    expect(minted.mock.calls[0]![5]! - Math.floor(Date.parse("2026-12-19T12:00:00.000Z") / 1000)).toBeLessThanOrEqual(86_400);

    now += 6 * 60 * 60 * 1000;
    await notifier.notify(notification);
    expect(minted).toHaveBeenCalledTimes(2);
  });

  it("carries the current attention count as the app badge", async () => {
    app = openAppDatabase(":memory:");
    subscribe(app, "device");
    const send = vi.fn<PushSend>(async () => undefined);
    const notifier = new PushNotifier({
      subscriptions: app.pushSubscriptions,
      activity: app.threadActivity,
      send,
      generateKeys: keys,
      vapidHeaders,
      badgeCount: () => 3,
    });
    await notifier.notify({ kind: "message", threadId: "t", threadTitle: "T" });
    expect(JSON.parse(send.mock.calls[0]![1]).notification.app_badge).toBe("3");
  });
});

describe("vapidSubjectFor", () => {
  it("prefers the configured subject, then an https origin, then the project contact", () => {
    expect(vapidSubjectFor("https://pizza.example.test", "mailto:ops@example.test")).toBe("mailto:ops@example.test");
    expect(vapidSubjectFor("https://pizza.example.test", undefined)).toBe("https://pizza.example.test");
    expect(vapidSubjectFor("http://pizza.example.test", undefined)).toMatch(/^https:\/\/github\.com\//);
    expect(vapidSubjectFor("https://localhost:5173", undefined)).toMatch(/^https:\/\/github\.com\//);
  });
});
