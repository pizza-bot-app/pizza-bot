/** Web Push for browsers and installed PWAs; the Electron shell notifies natively and never registers this. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { threadNotificationTag, type PushSubscriptionView } from "@pizza-bot/core";
import { errorMessage, type ApiClient } from "./api-client.js";
import { useAppToast } from "./components/AppToast.js";
import { L } from "./lexicon.js";

export const OPEN_THREAD_MESSAGE = "pizza:open-thread";
const OPEN_THREAD_PARAM = "thread";

export type PushPreferenceKey = "notifyOnUnread" | "notifyOnActionRequired";
export type PushPreferences = Record<PushPreferenceKey, boolean>;

/**
 * `install-required`: iOS exposes Web Push only to a Home Screen app, never to a Safari tab.
 * `insecure`: the Push API exists only in secure contexts.
 */
export type PushStatus =
  | "unsupported"
  | "insecure"
  | "install-required"
  | "denied"
  | "loading"
  | "off"
  | "on";

export interface PushNotifications {
  status: PushStatus;
  preferences: PushPreferences;
  busy: boolean;
  enable(): void;
  disable(): void;
  setPreference(key: PushPreferenceKey, value: boolean): void;
  sendTest(): void;
}

interface PushEnvironment {
  isSecureContext: boolean;
  hasPush: boolean;
  isIos: boolean;
  isStandalone: boolean;
  hasDesktopBridge: boolean;
}

const DEFAULT_PREFERENCES: PushPreferences = {
  notifyOnUnread: true,
  notifyOnActionRequired: true,
};

export function readPushEnvironment(): PushEnvironment {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    isSecureContext: window.isSecureContext,
    hasPush: "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    // iPadOS reports a desktop Mac user agent; touch support tells them apart.
    isIos:
      /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1),
    isStandalone: nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true,
    hasDesktopBridge: window.__PIZZA_NOTIFICATIONS__ !== undefined,
  };
}

/** The status before any subscription is consulted; `undefined` means push may be offered. */
export function environmentStatus(env: PushEnvironment): PushStatus | undefined {
  if (env.hasDesktopBridge) return "unsupported";
  // Browsers hide the Push API itself from insecure pages, so this precedes the feature test.
  if (!env.isSecureContext) return "insecure";
  if (env.hasPush) return undefined;
  if (env.isIos && !env.isStandalone) return "install-required";
  return "unsupported";
}

let serviceWorkerRegistration: Promise<ServiceWorkerRegistration> | undefined;

export function registerPushServiceWorker(env: PushEnvironment = readPushEnvironment()): void {
  if (environmentStatus(env) !== undefined) return;
  const registering = navigator.serviceWorker.register("./sw.js");
  registering.catch((error: unknown) => {
    console.error("service worker registration failed", error);
  });
  serviceWorkerRegistration = registering.then(() => navigator.serviceWorker.ready);
  // Callers handle the rejection when they need the worker; with permission denied none ever asks.
  serviceWorkerRegistration.catch(() => {});
}

/** Rejects when registration failed; `serviceWorker.ready` alone would wait forever. */
function pushRegistration(): Promise<ServiceWorkerRegistration> {
  return serviceWorkerRegistration ?? Promise.reject(new Error("The push service worker is not registered."));
}

export function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> {
  const base64 = (publicKey + "=".repeat((4 - (publicKey.length % 4)) % 4))
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  return view.every((byte, i) => byte === b[i]);
}

function upsertBody(subscription: PushSubscription) {
  const json = subscription.toJSON();
  return {
    subscription: {
      endpoint: subscription.endpoint,
      keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
    },
  };
}

function toPreferences(view: PushSubscriptionView): PushPreferences {
  return {
    notifyOnUnread: view.notifyOnUnread,
    notifyOnActionRequired: view.notifyOnActionRequired,
  };
}

/** Takes the `?thread=` a notification opened a fresh window with, and drops it from the address bar. */
export function consumeOpenThreadParam(): string | undefined {
  const url = new URL(window.location.href);
  const threadId = url.searchParams.get(OPEN_THREAD_PARAM) ?? undefined;
  if (threadId === undefined) return undefined;
  url.searchParams.delete(OPEN_THREAD_PARAM);
  window.history.replaceState(window.history.state, "", url.href);
  return threadId || undefined;
}

/** Mirrors the Inbox's attention count onto an installed app's icon; the desktop shell badges natively. */
export function useAppBadge(count: number | undefined): void {
  useEffect(() => {
    if (count === undefined || window.__PIZZA_NOTIFICATIONS__ || !("setAppBadge" in navigator)) return;
    const update = count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge();
    void update.catch(() => {});
  }, [count]);
}

export function usePushNotifications(
  client: ApiClient,
  onOpenThread: (threadId: string) => void,
  activeThreadId: string | null,
): PushNotifications {
  const toast = useAppToast();
  const initialStatus = useMemo(() => environmentStatus(readPushEnvironment()), []);
  const [status, setStatus] = useState<PushStatus>(initialStatus ?? "loading");
  const [preferences, setPreferences] = useState<PushPreferences>(DEFAULT_PREFERENCES);
  const [busy, setBusy] = useState(false);
  const subscriptionRef = useRef<PushSubscription | null>(null);
  // Preloaded so a tap on "Turn on" can call subscribe() before any await: Safari
  // only honors a subscribe made directly from the gesture's handler.
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const publicKeyRef = useRef<string | null>(null);
  const onOpenThreadRef = useRef(onOpenThread);
  onOpenThreadRef.current = onOpenThread;

  const pushSupported = initialStatus === undefined;

  useEffect(() => {
    if (!pushSupported) return;
    let alive = true;
    void (async () => {
      try {
        if (Notification.permission === "denied") {
          if (alive) setStatus("denied");
          return;
        }
        const [registration, { publicKey }] = await Promise.all([
          pushRegistration(),
          client.getPushConfig(),
        ]);
        registrationRef.current = registration;
        publicKeyRef.current = publicKey;
        const existing = await registration.pushManager.getSubscription();
        if (!existing || Notification.permission !== "granted") {
          if (alive) setStatus("off");
          return;
        }
        // A subscription made for another backend's key would be refused by every push service.
        if (!sameKey(existing.options.applicationServerKey, applicationServerKey(publicKey))) {
          await existing.unsubscribe().catch(() => false);
          if (alive) setStatus("off");
          return;
        }
        // Re-registering on every launch also heals an endpoint the browser rotated while closed.
        const view = await client.savePushSubscription(upsertBody(existing));
        if (!alive) return;
        subscriptionRef.current = existing;
        setPreferences(toPreferences(view));
        setStatus("on");
      } catch (error) {
        console.error("load push subscription failed", error);
        if (alive) setStatus("off");
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, pushSupported]);

  useEffect(() => {
    if (!pushSupported) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; threadId?: unknown } | null;
      if (data?.type === OPEN_THREAD_MESSAGE && typeof data.threadId === "string") {
        onOpenThreadRef.current(data.threadId);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    const pending = consumeOpenThreadParam();
    if (pending) onOpenThreadRef.current(pending);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [pushSupported]);

  useEffect(() => {
    if (!pushSupported || activeThreadId === null) return;
    const clear = () => {
      if (document.visibilityState !== "visible") return;
      void pushRegistration()
        .then((registration) =>
          registration.getNotifications({ tag: threadNotificationTag(activeThreadId) }),
        )
        .then((notifications) => {
          for (const notification of notifications) notification.close();
        })
        .catch(() => {});
    };
    clear();
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, [activeThreadId, pushSupported]);

  const enable = useCallback(() => {
    if (!pushSupported || busy) return;
    const registration = registrationRef.current;
    const publicKey = publicKeyRef.current;
    if (!registration || !publicKey) {
      toast({ title: L.pushEnableFailed, description: L.pushNotReady, tone: "error" });
      return;
    }
    setBusy(true);
    // subscribe() shows the permission prompt itself and must be the first await.
    void registration.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(publicKey) })
      .then(async (subscription) => {
        const view = await client.savePushSubscription(upsertBody(subscription));
        subscriptionRef.current = subscription;
        setPreferences(toPreferences(view));
        setStatus("on");
      })
      .catch((error) => {
        if (Notification.permission === "denied") setStatus("denied");
        else if (Notification.permission === "granted") {
          toast({ title: L.pushEnableFailed, description: errorMessage(error), tone: "error" });
        }
      })
      .finally(() => setBusy(false));
  }, [busy, client, pushSupported, toast]);

  const disable = useCallback(() => {
    const subscription = subscriptionRef.current;
    if (!subscription || busy) return;
    setBusy(true);
    void (async () => {
      try {
        await client.removePushSubscription(subscription.endpoint);
        await subscription.unsubscribe();
        subscriptionRef.current = null;
        setStatus("off");
      } catch (error) {
        toast({ title: L.pushSaveFailed, description: errorMessage(error), tone: "error" });
      } finally {
        setBusy(false);
      }
    })();
  }, [busy, client, toast]);

  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  // Each response settles only its own switch, and only if no newer toggle of it is in flight.
  const requestVersionsRef = useRef<Record<PushPreferenceKey, number>>({
    notifyOnUnread: 0,
    notifyOnActionRequired: 0,
  });
  const setPreference = useCallback(
    (key: PushPreferenceKey, value: boolean) => {
      const subscription = subscriptionRef.current;
      if (!subscription) return;
      const previous = preferencesRef.current[key];
      const version = ++requestVersionsRef.current[key];
      const settle = (saved: boolean) => {
        if (requestVersionsRef.current[key] === version) {
          setPreferences((current) => ({ ...current, [key]: saved }));
        }
      };
      setPreferences((current) => ({ ...current, [key]: value }));
      void client
        .savePushSubscription({ ...upsertBody(subscription), [key]: value })
        .then((view) => settle(view[key]))
        .catch((error) => {
          settle(previous);
          toast({ title: L.pushSaveFailed, description: errorMessage(error), tone: "error" });
        });
    },
    [client, toast],
  );

  const sendTest = useCallback(() => {
    const subscription = subscriptionRef.current;
    if (!subscription) return;
    void client
      .sendTestPush(subscription.endpoint)
      .then(() => toast({ title: L.pushTestSent, tone: "success" }))
      .catch((error) => {
        toast({ title: L.pushTestFailed, description: errorMessage(error), tone: "error" });
      });
  }, [client, toast]);

  return useMemo(
    () => ({ status, preferences, busy, enable, disable, setPreference, sendTest }),
    [status, preferences, busy, enable, disable, setPreference, sendTest],
  );
}
