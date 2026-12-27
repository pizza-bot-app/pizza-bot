import source from "../public/sw.js?raw";
import { describe, expect, it, vi } from "vitest";
import { OPEN_THREAD_MESSAGE } from "./push-notifications.js";

type Handler = (event: Record<string, unknown>) => void;

function loadWorker(windows: Array<{ url: string; focus: () => Promise<void>; postMessage: (m: unknown) => void }> = []) {
  const handlers = new Map<string, Handler>();
  const self = {
    location: { origin: "https://pizza.example.test" },
    registration: {
      scope: "https://pizza.example.test/",
      showNotification: vi.fn(async () => undefined),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => windows),
      openWindow: vi.fn(async () => undefined),
    },
    skipWaiting: vi.fn(),
    navigator: {
      setAppBadge: vi.fn(async () => undefined),
      clearAppBadge: vi.fn(async () => undefined),
    },
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
  };
  new Function("self", source)(self);
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    let pending: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
  };
  return { self, dispatch };
}

describe("service worker", () => {
  it("shows a declarative message with its tag so a conversation keeps one notification", async () => {
    const { self, dispatch } = loadWorker();
    const payload = {
      web_push: 8030,
      notification: {
        title: "Action required",
        body: "Report is waiting.",
        navigate: "https://pizza.example.test/?thread=t-1",
        tag: "thread:t-1",
        icon: "https://pizza.example.test/icons/icon-192.png",
        badge: "https://pizza.example.test/icons/badge-96.png",
        data: { threadId: "t-1" },
        app_badge: "2",
      },
    };
    await dispatch("push", { data: { json: () => payload, text: () => JSON.stringify(payload) } });
    expect(self.registration.showNotification).toHaveBeenCalledWith("Action required", {
      body: "Report is waiting.",
      icon: "https://pizza.example.test/icons/icon-192.png",
      badge: "https://pizza.example.test/icons/badge-96.png",
      tag: "thread:t-1",
      renotify: true,
      data: { threadId: "t-1" },
    });
    expect(self.navigator.setAppBadge).toHaveBeenCalledWith(2);
  });

  it("clears the badge when the count reaches zero", async () => {
    const { self, dispatch } = loadWorker();
    const payload = { web_push: 8030, notification: { title: "Run finished", navigate: "https://x.test/", app_badge: "0" } };
    await dispatch("push", { data: { json: () => payload, text: () => "" } });
    expect(self.navigator.clearAppBadge).toHaveBeenCalled();
    expect(self.navigator.setAppBadge).not.toHaveBeenCalled();
  });

  it("still shows a notification for a payload it cannot parse", async () => {
    const { self, dispatch } = loadWorker();
    await dispatch("push", {
      data: {
        json: () => {
          throw new SyntaxError("bad");
        },
        text: () => "plain text",
      },
    });
    expect(self.registration.showNotification).toHaveBeenCalledWith("Pizza Bot", {
      body: "plain text",
      icon: "icons/icon-192.png",
      badge: "icons/badge-96.png",
      data: { threadId: null },
    });
  });

  it("focuses an open window and asks it to open the thread", async () => {
    const window = { url: "https://pizza.example.test/", focus: vi.fn(async () => undefined), postMessage: vi.fn() };
    const { self, dispatch } = loadWorker([window]);
    const close = vi.fn();
    await dispatch("notificationclick", { notification: { close, data: { threadId: "t-1" } } });
    expect(close).toHaveBeenCalled();
    expect(window.focus).toHaveBeenCalled();
    expect(window.postMessage).toHaveBeenCalledWith({ type: OPEN_THREAD_MESSAGE, threadId: "t-1" });
    expect(self.clients.openWindow).not.toHaveBeenCalled();
  });

  it("opens the app at the thread when no window is open", async () => {
    const { self, dispatch } = loadWorker();
    await dispatch("notificationclick", { notification: { close: vi.fn(), data: { threadId: "t 1" } } });
    expect(self.clients.openWindow).toHaveBeenCalledWith("https://pizza.example.test/?thread=t+1");
  });
});
