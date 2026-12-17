import { describe, expect, it } from "vitest";
import { pendingCard, snapshotPhase } from "../../protocol-stream-store.js";
import { sessionStatus } from "./WorkSessionCard.js";

const started = "2026-12-16T12:00:00.000Z";
const at = (seconds: number) => Date.parse(started) + seconds * 1000;

describe("sessionStatus", () => {
  it("follows the live session's checkpoint phase", () => {
    expect(sessionStatus({ phase: "running", failed: false }, true, true, started, at(5))).toBe("running");
    expect(sessionStatus({ phase: "waiting", failed: false }, true, true, started, at(5))).toBe("waiting");
    expect(sessionStatus({ phase: "idle", failed: false }, true, true, started, at(5))).toBeUndefined();
  });

  it("reads a past session as done even if its thread is busy with a newer one", () => {
    expect(sessionStatus({ phase: "running", failed: false }, false, true, started, at(5))).toBeUndefined();
  });

  it("treats a live session as starting until its first read, for a minute", () => {
    expect(sessionStatus({ failed: false }, true, false, started, at(5))).toBe("running");
    expect(sessionStatus({ failed: false }, true, false, started, at(61))).toBeUndefined();
  });

  it("trusts a read that finds nothing running, as for a workflow run that failed at once", () => {
    expect(sessionStatus({ phase: "idle", failed: false }, true, false, started, at(5))).toBeUndefined();
  });

  it("reports a failed read", () => {
    expect(sessionStatus({ failed: true }, false, false, started, at(5))).toBe("error");
  });
});

describe("snapshotPhase", () => {
  it("trusts the server's run flag over a pending step left by a restart", () => {
    expect(snapshotPhase({ next: ["model_request"], running: false })).toBe("idle");
    expect(snapshotPhase({ next: ["model_request"], running: true })).toBe("running");
    expect(snapshotPhase({ next: ["model_request"] })).toBe("running");
    expect(snapshotPhase({ next: [], awaitingInput: true, running: false })).toBe("waiting");
  });
});

describe("pendingCard", () => {
  it("shows an agent's paused tool call as the chat's approval card", () => {
    const pending = pendingCard([
      {
        id: "int-1",
        value: {
          actionRequests: [{ name: "ask_user", args: { question: "Which room?" } }],
          reviewConfigs: [{ allowedDecisions: ["respond"] }],
        },
      },
    ]);
    expect(pending).toMatchObject({
      count: 1,
      card: { type: "tool-ask_user", toolCallId: "int-1", state: "approval-requested", allowedDecisions: ["respond"] },
    });
  });

  it("has no card for a workflow's human-node pause", () => {
    expect(pendingCard([{ id: "int-2", value: { question: "Approve the plan?" } }])).toBeUndefined();
    expect(pendingCard(undefined)).toBeUndefined();
  });
});
