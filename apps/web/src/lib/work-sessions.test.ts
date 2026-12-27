import { describe, expect, it } from "vitest";
import { checkInMarker, type TodoEvent } from "@pizza-bot/core";
import type { UIMessageLike } from "@/projection";
import { checkInOutcome, sessionForCheckIn, workSessions } from "./work-sessions.js";

const user = (id: string, text = "check in"): UIMessageLike => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, parts: UIMessageLike["parts"]): UIMessageLike => ({ id, role: "assistant", parts });
const tool = (id: string, name: string, state: "output-available" | "input-available" = "output-available") => ({
  type: `tool-${name}` as const,
  toolCallId: id,
  state,
});

describe("workSessions", () => {
  it("starts a session at each check-in prompt and keeps its tools and last text", () => {
    const sessions = workSessions([
      user("u1"),
      assistant("a1", [tool("t1", "search"), { type: "text", text: "first" }, { type: "text", text: "Found two places." }]),
      user("u2"),
      assistant("a2", [tool("t2", "update_todo", "input-available")]),
    ]);
    expect(sessions).toEqual([
      { prompt: "check in", steps: [{ id: "t1", name: "search", state: "output-available" }], summary: "Found two places." },
      { prompt: "check in", steps: [{ id: "t2", name: "update_todo", state: "input-available" }] },
    ]);
  });

  it("treats a thread without prompts as one session", () => {
    expect(workSessions([assistant("a1", [tool("t1", "draft")])])).toHaveLength(1);
  });
});

describe("sessionForCheckIn", () => {
  it("finds each check-in's session by its marker, even when an earlier check-in never reached the thread", () => {
    // e1 was recorded but its run never wrote a prompt; e2 and e3 did.
    const sessions = workSessions([
      user("u2", `Check in.\n\n${checkInMarker("e2")}`),
      assistant("a2", [tool("t2", "search")]),
      user("u3", `Check in.\n\n${checkInMarker("e3")}`),
      assistant("a3", [tool("t3", "notify_user")]),
    ]);
    expect(sessionForCheckIn(sessions, "e1")).toBeUndefined();
    expect(sessionForCheckIn(sessions, "e2")?.steps.map((s) => s.id)).toEqual(["t2"]);
    expect(sessionForCheckIn(sessions, "e3")?.steps.map((s) => s.id)).toEqual(["t3"]);
  });
});

describe("checkInOutcome", () => {
  const event = (id: string, kind: TodoEvent["kind"], threadId?: string): TodoEvent =>
    ({ id, at: "", kind, actor: "planner", ...(threadId ? { threadId } : {}) }) as TodoEvent;
  it("reports a failure or cut-off recorded before the thread's next check-in", () => {
    const history = [
      event("1", "check-in", "t"),
      event("2", "failed", "t"),
      event("3", "check-in", "t"),
      event("4", "interrupted", "t"),
      event("5", "check-in", "t"),
      event("6", "progress"),
    ];
    expect(checkInOutcome(history, "1")).toBe("failed");
    expect(checkInOutcome(history, "3")).toBe("interrupted");
    expect(checkInOutcome(history, "5")).toBeUndefined();
  });
});
