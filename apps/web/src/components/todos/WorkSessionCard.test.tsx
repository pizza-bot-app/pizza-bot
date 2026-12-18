import { describe, expect, it } from "vitest";
import { pendingCard, snapshotPhase } from "../../protocol-stream-store.js";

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
