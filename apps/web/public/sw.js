// Service worker for Web Push only: it adds no fetch handler, so the network and
// the server's cache headers stay the sole authority over what the app loads.

const OPEN_THREAD_MESSAGE = "pizza:open-thread";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// The server sends W3C declarative push messages ({ web_push: 8030, notification }).
// Safari 18.4+ shows those without waking this worker; every other browser lands here.
self.addEventListener("push", (event) => {
  let message;
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { notification: { body: event.data ? event.data.text() : "" } };
  }
  const notification = (message && typeof message.notification === "object" && message.notification) || {};
  const tag = typeof notification.tag === "string" ? notification.tag : undefined;
  const data = notification.data && typeof notification.data === "object" ? notification.data : {};
  // Every push must show a notification: Safari revokes a subscription whose
  // pushes arrive without one, so there is deliberately no "app is open" skip.
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(
        typeof notification.title === "string" ? notification.title : "Pizza Bot",
        {
          body: typeof notification.body === "string" ? notification.body : "",
          icon: typeof notification.icon === "string" ? notification.icon : "icons/icon-192.png",
          badge: typeof notification.badge === "string" ? notification.badge : "icons/badge-96.png",
          ...(tag ? { tag, renotify: true } : {}),
          data: { threadId: typeof data.threadId === "string" ? data.threadId : null },
        },
      ),
      applyBadge(notification.app_badge),
    ]),
  );
});

function applyBadge(value) {
  const count = Number.parseInt(value, 10);
  if (!Number.isFinite(count) || !("setAppBadge" in self.navigator)) return Promise.resolve();
  const update = count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge();
  return update.catch(() => {});
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const threadId = event.notification.data && event.notification.data.threadId;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (existing) {
        await existing.focus();
        if (threadId) existing.postMessage({ type: OPEN_THREAD_MESSAGE, threadId });
        return;
      }
      const url = new URL(self.registration.scope);
      if (threadId) url.searchParams.set("thread", threadId);
      await self.clients.openWindow(url.href);
    })(),
  );
});
