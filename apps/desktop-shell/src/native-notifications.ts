import {
  threadNotificationNeedsAction,
  type ThreadNotification,
} from "@pizza-bot/core";

export const NATIVE_NOTIFICATION_CHANNELS = {
  activeThread: "pizza:notifications:active-thread",
  openThread: "pizza:notifications:open-thread",
  settings: "pizza:notifications:settings",
  updateSettings: "pizza:notifications:update-settings",
} as const;

export type NativeNotificationRequest = ThreadNotification;

export interface NativeNotificationPreferences {
  notifyOnRunCompletion: boolean;
  notifyOnActionRequired: boolean;
}

export interface NativeNotificationContext {
  windowFocused: boolean;
  activeThreadId: string | null;
}

export class BoundedRetention<T> {
  private readonly values = new Set<T>();

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("retention limit must be a positive integer");
    }
  }

  retain(value: T): () => void {
    this.values.add(value);
    while (this.values.size > this.limit) {
      const oldest = this.values.values().next().value as T | undefined;
      if (oldest === undefined) break;
      this.values.delete(oldest);
    }
    return () => {
      this.values.delete(value);
    };
  }

  get size(): number {
    return this.values.size;
  }
}

export function nativeNotificationEnabled(
  request: NativeNotificationRequest,
  preferences: NativeNotificationPreferences,
  context: NativeNotificationContext,
): boolean {
  if (
    context.windowFocused &&
    context.activeThreadId === request.threadId
  ) {
    return false;
  }
  return threadNotificationNeedsAction(request)
    ? preferences.notifyOnActionRequired
    : preferences.notifyOnRunCompletion;
}
