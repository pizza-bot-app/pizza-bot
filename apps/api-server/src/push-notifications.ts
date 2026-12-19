/** Sends Web Push alerts for durable thread activity to every subscribed browser or installed PWA. */
import { createHash } from "node:crypto";
import * as webPush from "web-push";
import {
  threadNotificationCopy,
  threadNotificationForActivity,
  threadNotificationNeedsAction,
  threadNotificationTag,
  type DeclarativePushMessage,
  type ThreadActivityEvent,
  type ThreadNotification,
} from "@pizza-bot/core";
import type {
  PushSubscriptionRecord,
  PushSubscriptionStore,
  ThreadActivityStore,
  VapidKeyPair,
} from "@pizza-bot/storage";
import { getLogger } from "@pizza-bot/logging";

const pushLog = getLogger("push");

/** Used when neither PIZZA_VAPID_SUBJECT nor an https subscribing origin names a contact. */
const FALLBACK_VAPID_SUBJECT = "https://github.com/pizza-bot-app/pizza-bot";
const PUSH_TTL_SECONDS = 24 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;
/** Apple rejects a VAPID token that expires more than a day out. */
const VAPID_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
/** Apple asks senders not to mint a new token more than once an hour; reuse stays well inside the lifetime. */
const VAPID_TOKEN_REUSE_MS = 6 * 60 * 60 * 1000;

export type PushSend = (
  subscription: webPush.PushSubscription,
  payload: string,
  options: webPush.RequestOptions,
) => Promise<unknown>;

export type VapidHeaders = typeof webPush.getVapidHeaders;

export interface PushNotifierOptions {
  subscriptions: PushSubscriptionStore;
  activity: ThreadActivityStore;
  send?: PushSend;
  generateKeys?: () => VapidKeyPair;
  vapidHeaders?: VapidHeaders;
  /** PIZZA_VAPID_SUBJECT: a `mailto:` or `https:` contact for push services. */
  subject?: string;
  /** The Home Screen badge to show once this alert lands; omitted, devices keep their badge. */
  badgeCount?: () => number;
  now?: () => number;
}

interface PushContent {
  title: string;
  body: string;
  tag: string;
  threadId?: string;
}

export function pushContentFor(notification: ThreadNotification): PushContent {
  return {
    ...threadNotificationCopy(notification),
    threadId: notification.threadId,
    tag: threadNotificationTag(notification.threadId),
  };
}

/** `origin` is the device's own: the URLs must resolve against the app that subscribed. */
export function declarativeMessage(
  content: PushContent,
  origin: string,
  badge: number | undefined,
): DeclarativePushMessage {
  const navigate = new URL("/", origin);
  if (content.threadId) navigate.searchParams.set("thread", content.threadId);
  return {
    web_push: 8030,
    notification: {
      title: content.title,
      body: content.body,
      navigate: navigate.href,
      tag: content.tag,
      renotify: true,
      icon: new URL("/icons/icon-192.png", origin).href,
      badge: new URL("/icons/badge-96.png", origin).href,
      data: content.threadId ? { threadId: content.threadId } : {},
      ...(badge === undefined ? {} : { app_badge: String(badge) }),
    },
  };
}

export function wantsNotification(
  subscription: PushSubscriptionRecord,
  notification: ThreadNotification,
): boolean {
  return threadNotificationNeedsAction(notification)
    ? subscription.notifyOnActionRequired
    : subscription.notifyOnUnread;
}

/** Apple rejects VAPID tokens whose subject is not a reachable contact, including `localhost`. */
export function vapidSubjectFor(origin: string, configured: string | undefined): string {
  if (configured) return configured;
  try {
    const url = new URL(origin);
    if (url.protocol === "https:" && url.hostname !== "localhost") return url.origin;
  } catch {
    // An unparseable stored origin falls through to the project contact.
  }
  return FALLBACK_VAPID_SUBJECT;
}

export function isValidVapidSubject(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "mailto:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** A push service's Topic header collapses undelivered messages; it allows at most 32 URL-safe characters. */
function topicFor(threadId: string): string {
  return createHash("sha256").update(threadId).digest("base64url").slice(0, 32);
}

function isGone(error: unknown): boolean {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return status === 404 || status === 410;
}

export class PushNotifier {
  private readonly send: PushSend;
  private readonly vapidHeaders: VapidHeaders;
  private readonly now: () => number;
  private readonly keys: VapidKeyPair;
  private readonly tokens = new Map<string, { authorization: string; mintedAt: number }>();
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: PushNotifierOptions) {
    this.send = options.send ?? webPush.sendNotification;
    this.vapidHeaders = options.vapidHeaders ?? webPush.getVapidHeaders;
    this.now = options.now ?? Date.now;
    this.keys = options.subscriptions.vapidKeys(
      options.generateKeys ?? webPush.generateVAPIDKeys,
    );
  }

  get publicKey(): string {
    return this.keys.publicKey;
  }

  start(): void {
    this.unsubscribe ??= this.options.activity.subscribe((event) => this.onActivity(event));
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.allSettled([...this.inFlight]);
  }

  /** Resolves once every matching device has been tried; failures are logged, not thrown. */
  async notify(notification: ThreadNotification): Promise<void> {
    const content = pushContentFor(notification);
    const badge = this.badge();
    const urgent = threadNotificationNeedsAction(notification);
    await Promise.allSettled(
      this.options.subscriptions
        .list()
        .filter((subscription) => wantsNotification(subscription, notification))
        .map((subscription) =>
          this.deliver(subscription, () => declarativeMessage(content, subscription.origin, badge), {
            urgency: urgent ? "high" : "normal",
            topic: topicFor(notification.threadId),
          }),
        ),
    );
  }

  /** Throws so a caller asking for a test alert learns why it never arrived. */
  async sendTest(subscription: PushSubscriptionRecord): Promise<void> {
    const message = declarativeMessage(
      {
        title: "Notifications are on",
        body: "Pizza Bot will alert this device when work needs you.",
        tag: "pizza-bot:test",
      },
      subscription.origin,
      this.badge(),
    );
    await this.send(
      toWebPushSubscription(subscription),
      JSON.stringify(message),
      this.requestOptions(subscription, { urgency: "normal" }),
    );
  }

  private badge(): number | undefined {
    try {
      return this.options.badgeCount?.();
    } catch (error) {
      pushLog.warn("Push badge count failed", {
        event: "push.badge_failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private onActivity(event: ThreadActivityEvent): void {
    const notification = threadNotificationForActivity(event);
    if (!notification) return;
    const pending = this.notify(notification)
      .catch((error: unknown) => {
        pushLog.error("Push fan-out failed", error, { event: "push.fanout_failed" });
      })
      .finally(() => this.inFlight.delete(pending));
    this.inFlight.add(pending);
  }

  /** Everything per device runs inside the catch, so one bad row cannot stop the rest. */
  private async deliver(
    subscription: PushSubscriptionRecord,
    message: () => DeclarativePushMessage,
    options: Pick<webPush.RequestOptions, "urgency" | "topic">,
  ): Promise<void> {
    try {
      await this.send(
        toWebPushSubscription(subscription),
        JSON.stringify(message()),
        this.requestOptions(subscription, options),
      );
    } catch (error) {
      if (isGone(error)) {
        this.options.subscriptions.delete(subscription.endpoint);
        pushLog.info("Removed expired push subscription", {
          event: "push.subscription_expired",
          pushService: pushServiceHost(subscription.endpoint),
        });
        return;
      }
      pushLog.warn("Push delivery failed", {
        event: "push.delivery_failed",
        pushService: pushServiceHost(subscription.endpoint),
        statusCode: (error as { statusCode?: unknown } | null)?.statusCode,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestOptions(
    subscription: PushSubscriptionRecord,
    options: Pick<webPush.RequestOptions, "urgency" | "topic">,
  ): webPush.RequestOptions {
    return {
      ...options,
      TTL: PUSH_TTL_SECONDS,
      timeout: PUSH_TIMEOUT_MS,
      headers: { Authorization: this.authorization(subscription) },
    };
  }

  /** One token per push service and contact, reused instead of signed per request. */
  private authorization(subscription: PushSubscriptionRecord): string {
    const audience = new URL(subscription.endpoint).origin;
    const subject = vapidSubjectFor(subscription.origin, this.options.subject);
    const key = `${audience} ${subject}`;
    const now = this.now();
    const cached = this.tokens.get(key);
    if (cached && now - cached.mintedAt < VAPID_TOKEN_REUSE_MS) return cached.authorization;
    const { Authorization } = this.vapidHeaders(
      audience,
      subject,
      this.keys.publicKey,
      this.keys.privateKey,
      "aes128gcm",
      Math.floor(now / 1000) + VAPID_TOKEN_LIFETIME_SECONDS,
    );
    this.tokens.set(key, { authorization: Authorization, mintedAt: now });
    return Authorization;
  }
}

function pushServiceHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "invalid endpoint";
  }
}

function toWebPushSubscription(record: PushSubscriptionRecord): webPush.PushSubscription {
  return { endpoint: record.endpoint, keys: { p256dh: record.p256dh, auth: record.auth } };
}
