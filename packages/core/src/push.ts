/** Wire shapes for registering a device's Web Push subscription and its alert preferences. */
import { z } from "zod";

const base64Url = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+=*$/, "must be base64url");

export const pushEndpointSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }, "must be an https URL");

export const pushPreferencesPatchSchema = z.object({
  notifyOnUnread: z.boolean().optional(),
  notifyOnActionRequired: z.boolean().optional(),
});

/** `subscription` is `PushSubscription.toJSON()` as the browser produces it. */
export const pushSubscriptionUpsertSchema = pushPreferencesPatchSchema.extend({
  subscription: z.object({
    endpoint: pushEndpointSchema,
    keys: z.object({ p256dh: base64Url, auth: base64Url }),
  }),
});
export type PushSubscriptionUpsert = z.infer<typeof pushSubscriptionUpsertSchema>;

export const pushEndpointRequestSchema = z.object({ endpoint: pushEndpointSchema });

export interface PushSubscriptionView {
  endpoint: string;
  notifyOnUnread: boolean;
  notifyOnActionRequired: boolean;
}

export interface PushConfig {
  publicKey: string;
}

/** One notification per conversation: a newer alert replaces the older one on the device. */
export function threadNotificationTag(threadId: string): string {
  return `thread:${threadId}`;
}

/**
 * The W3C declarative push message. Safari 18.4+ shows it without waking the
 * service worker; other browsers hand the same JSON to the service worker.
 */
export interface DeclarativePushMessage {
  web_push: 8030;
  notification: {
    title: string;
    body: string;
    /** Absolute URL opened when the notification is activated. */
    navigate: string;
    tag?: string;
    renotify?: boolean;
    icon?: string;
    /** Monochrome status-bar icon; Android draws it in place of a generic one. */
    badge?: string;
    data?: { threadId?: string };
    /** WebKit reads the Home Screen badge from here, as a decimal string; "0" clears it. */
    app_badge?: string;
  };
}

interface AttentionThread {
  unread: boolean;
  awaitingAction: boolean;
  snoozedUntil?: string;
  background?: boolean;
}

interface AttentionTodo {
  completed: boolean;
  attention?: unknown;
}

/** The app badge: Inbox conversations that are unread or waiting, plus open Todos asking for attention. */
export function attentionCount(
  threads: readonly AttentionThread[],
  todos: readonly AttentionTodo[],
  now = Date.now(),
): number {
  const waiting = (thread: AttentionThread) =>
    thread.awaitingAction && !(thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now);
  return (
    threads.filter((thread) => !thread.background && (thread.unread || waiting(thread))).length +
    todos.filter((todo) => !todo.completed && todo.attention !== undefined).length
  );
}
