import { describe, expect, it } from "vitest";
import {
  threadNotificationCopy,
  threadNotificationForActivity,
  threadNotificationNeedsAction,
  type ThreadActivityEvent,
} from "./thread-activity.js";

function activity(seq: number, outcome: ThreadActivityEvent["outcome"]): ThreadActivityEvent {
  return {
    seq,
    eventId: `event-${seq}`,
    threadId: "thread-1",
    runId: `run-${seq}`,
    outcome,
    interruptIds: outcome === "interrupted" ? ["approval"] : [],
    threadTitle: "Quarterly report",
    createdAt: "2026-08-09T10:00:00.000Z",
  };
}

describe("thread notifications", () => {
  it("maps terminal outcomes to notifications except cancellation", () => {
    expect(threadNotificationForActivity(activity(1, "success"))).toMatchObject({
      kind: "run-complete",
    });
    expect(threadNotificationForActivity(activity(2, "error"))).toMatchObject({
      kind: "run-failed",
      reason: "error",
    });
    expect(threadNotificationForActivity(activity(3, "timeout"))).toMatchObject({
      kind: "run-failed",
      reason: "timeout",
    });
    expect(
      threadNotificationForActivity(activity(4, "interrupted")),
    ).toMatchObject({ kind: "action-required" });
    expect(threadNotificationForActivity(activity(5, "cancelled"))).toBeUndefined();
    expect(threadNotificationForActivity(activity(6, "message"))).toMatchObject({
      kind: "message",
    });
  });

  it("treats approvals and notify_user messages as needing the user", () => {
    const outcomes = ["success", "error", "timeout", "interrupted", "message"] as const;
    const needsAction = outcomes.map((outcome, index) =>
      threadNotificationNeedsAction(threadNotificationForActivity(activity(index + 1, outcome))!),
    );
    expect(needsAction).toEqual([false, false, false, true, true]);
  });

  it("builds concise platform copy for each notification kind", () => {
    expect(
      threadNotificationCopy({
        kind: "run-complete",
        threadId: "thread-1",
        threadTitle: "  Daily   digest  ",
      }),
    ).toEqual({
      title: "Run finished",
      body: "Daily digest has finished.",
    });
    expect(
      threadNotificationCopy({
        kind: "action-required",
        threadId: "thread-1",
        threadTitle: "Send report",
      }),
    ).toEqual({
      title: "Action required",
      body: "Send report is waiting for your input.",
    });
    expect(
      threadNotificationCopy({
        kind: "message",
        threadId: "thread-1",
        threadTitle: "Researcher",
      }),
    ).toEqual({
      title: "New message",
      body: "Researcher sent you a message.",
    });
    expect(
      threadNotificationCopy({
        kind: "run-failed",
        reason: "error",
        threadId: "thread-1",
        threadTitle: "Send report",
      }),
    ).toEqual({
      title: "Run failed",
      body: "Send report stopped before finishing.",
    });
    expect(
      threadNotificationCopy({
        kind: "run-failed",
        reason: "timeout",
        threadId: "thread-1",
        threadTitle: "Send report",
      }),
    ).toEqual({
      title: "Run timed out",
      body: "Send report did not finish in time.",
    });
  });

  it("bounds long Unicode thread titles", () => {
    const copy = threadNotificationCopy({
      kind: "run-complete",
      threadId: "thread-1",
      threadTitle: "🍕".repeat(80),
    });

    expect(Array.from(copy.body).length).toBeLessThan(80);
    expect(copy.body).toContain("...");
  });

});
