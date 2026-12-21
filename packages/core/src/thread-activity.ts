import { z } from "zod";

/** The placeholder title a thread carries until one is generated. */
export const DEFAULT_TITLE = "New conversation";

export const threadActivityOutcomeSchema = z.enum([
  "success",
  "error",
  "timeout",
  "interrupted",
  "cancelled",
  "message",
]);
export type ThreadActivityOutcome = z.infer<
  typeof threadActivityOutcomeSchema
>;

export const threadActivityEventSchema = z.object({
  seq: z.number().int().positive(),
  eventId: z.string().min(1),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  outcome: threadActivityOutcomeSchema,
  interruptIds: z.array(z.string()),
  threadTitle: z.string(),
  createdAt: z.string(),
});
export type ThreadActivityEvent = z.infer<typeof threadActivityEventSchema>;

export const threadActivityReadySchema = z.object({
  cursor: z.number().int().nonnegative(),
});

interface ThreadNotificationBase {
  threadId: string;
  threadTitle: string;
}

export type ThreadNotification =
  | (ThreadNotificationBase & {
      kind: "run-complete" | "action-required" | "message";
    })
  | (ThreadNotificationBase & {
      kind: "run-failed";
      reason: "error" | "timeout";
    });

export interface ThreadNotificationCopy {
  title: string;
  body: string;
}

const MAX_NOTIFICATION_TITLE_CODE_POINTS = 48;

export function threadNotificationForActivity(
  event: ThreadActivityEvent,
): ThreadNotification | undefined {
  const base = { threadId: event.threadId, threadTitle: event.threadTitle };
  switch (event.outcome) {
    case "success":
      return { ...base, kind: "run-complete" };
    case "error":
    case "timeout":
      return { ...base, kind: "run-failed", reason: event.outcome };
    case "interrupted":
      return { ...base, kind: "action-required" };
    case "message":
      return { ...base, kind: "message" };
    case "cancelled":
      return undefined;
  }
}

/**
 * A `notify_user` message is addressed to the user the way a pending approval is,
 * so it follows the action-required preference rather than the finished-run one.
 */
export function threadNotificationNeedsAction(
  notification: ThreadNotification,
): boolean {
  return notification.kind === "action-required" || notification.kind === "message";
}

export function threadNotificationCopy(
  notification: ThreadNotification,
): ThreadNotificationCopy {
  const normalizedTitle = notification.threadTitle.trim().replace(/\s+/g, " ");
  const codePoints = Array.from(normalizedTitle || "Conversation");
  const shortened =
    codePoints.length > MAX_NOTIFICATION_TITLE_CODE_POINTS
      ? `${codePoints.slice(0, MAX_NOTIFICATION_TITLE_CODE_POINTS - 3).join("")}...`
      : codePoints.join("");
  switch (notification.kind) {
    case "action-required":
      return {
        title: "Action required",
        body: `${shortened} is waiting for your input.`,
      };
    case "run-failed":
      return notification.reason === "timeout"
        ? { title: "Run timed out", body: `${shortened} did not finish in time.` }
        : { title: "Run failed", body: `${shortened} stopped before finishing.` };
    case "run-complete":
      return { title: "Run finished", body: `${shortened} has finished.` };
    case "message":
      return { title: "New message", body: `${shortened} sent you a message.` };
  }
}
