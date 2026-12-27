import { describe, expect, it } from "vitest";
import { ProtocolStreamStore, pendingCard, snapshotPhase } from "../../protocol-stream-store.js";
import { workSessions } from "../../lib/work-sessions.js";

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
      actions: [{ toolName: "ask_user", allowedDecisions: ["respond"] }],
      card: { type: "tool-ask_user", toolCallId: "int-1", state: "approval-requested", allowedDecisions: ["respond"] },
    });
  });

  it("has no card for a workflow's human-node pause", () => {
    expect(pendingCard([{ id: "int-2", value: { question: "Approve the plan?" } }])).toBeUndefined();
    expect(pendingCard(undefined)).toBeUndefined();
  });
});

describe("ProtocolStreamStore.readSnapshot", () => {
  function storeReading(state: unknown) {
    const store = new ProtocolStreamStore();
    (store as unknown as { apiClient: { getState: () => Promise<unknown> } }).apiClient = {
      getState: async () => state,
    };
    return store;
  }

  it("reads the state route's plain messages as user and assistant turns", async () => {
    const store = storeReading({
      values: {
        messages: [
          { id: "msg_1", type: "human", content: "Check in." },
          { id: "msg_2", type: "ai", content: "", tool_calls: [{ id: "call_1", name: "search", args: {} }] },
          { id: "msg_3", type: "tool", content: "ok", tool_call_id: "call_1" },
          { id: "msg_4", type: "ai", content: "Found two." },
          { id: "msg_5", type: "human", content: "Check in again." },
        ],
      },
      next: [],
      running: false,
    });
    const snapshot = await store.readSnapshot("bg");
    expect(snapshot.messages.filter((m) => m.role === "user")).toHaveLength(2);
    expect(workSessions(snapshot.messages)).toHaveLength(2);
  });

  it("marks a paused tool call as waiting on the user, and seals one a finished run left open", async () => {
    const paused = await storeReading({
      values: {
        messages: [
          { id: "m1", type: "human", content: "Check in." },
          { id: "m2", type: "ai", content: "", tool_calls: [{ id: "call_1", name: "ask_user", args: { question: "Which room?" } }] },
        ],
      },
      next: ["tools"],
      awaitingInput: true,
      interrupts: [
        {
          id: "int-1",
          value: {
            actionRequests: [{ name: "ask_user", args: { question: "Which room?" } }],
            reviewConfigs: [{ allowedDecisions: ["respond"] }],
          },
        },
      ],
    }).readSnapshot("bg");
    expect(workSessions(paused.messages)[0]?.steps[0]?.state).toBe("approval-requested");

    const ended = await storeReading({
      values: {
        messages: [
          { id: "m1", type: "human", content: "Check in." },
          { id: "m2", type: "ai", content: "", tool_calls: [{ id: "call_1", name: "search", args: {} }] },
        ],
      },
      next: [],
      running: false,
    }).readSnapshot("bg");
    expect(workSessions(ended.messages)[0]?.steps[0]?.state).toBe("output-error");
  });
});
