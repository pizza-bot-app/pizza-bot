import { describe, expect, it } from "vitest";
import type { TodoEvent } from "@pizza-bot/core";
import type { UIMessageLike } from "@/projection";
import { checkInFailed, checkInOrdinal, workSessions } from "./work-sessions.js";

const user = (id: string): UIMessageLike => ({ id, role: "user", parts: [{ type: "text", text: "check in" }] });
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
      { steps: [{ id: "t1", name: "search", state: "output-available" }], summary: "Found two places." },
      { steps: [{ id: "t2", name: "update_todo", state: "input-available" }] },
    ]);
  });

  it("treats a thread without prompts as one session", () => {
    expect(workSessions([assistant("a1", [tool("t1", "draft")])])).toHaveLength(1);
  });
});

describe("checkInOrdinal", () => {
  const event = (id: string, threadId: string, kind: TodoEvent["kind"] = "check-in"): TodoEvent => ({
    id,
    at: "2026-12-16T00:00:00Z",
    kind,
    actor: "planner",
    threadId,
  });
  const history = [event("e1", "t1"), event("e2", "t2"), event("e3", "t1", "asked"), event("e4", "t1")];

  it("counts only that thread's check-ins, oldest first", () => {
    expect(checkInOrdinal(history, "e1")).toBe(0);
    expect(checkInOrdinal(history, "e2")).toBe(0);
    expect(checkInOrdinal(history, "e4")).toBe(1);
  });

  it("ignores events that are not check-ins", () => {
    expect(checkInOrdinal(history, "e3")).toBeUndefined();
  });
});

describe("checkInFailed", () => {
  const event = (id: string, kind: TodoEvent["kind"], threadId?: string): TodoEvent =>
    ({ id, at: "", kind, actor: "triage", ...(threadId ? { threadId } : {}) }) as TodoEvent;
  it("finds a failure recorded before the thread's next check-in", () => {
    const history = [
      event("1", "check-in", "t"),
      event("2", "failed", "t"),
      event("3", "check-in", "t"),
      event("4", "progress"),
    ];
    expect(checkInFailed(history, "1")).toBe(true);
    expect(checkInFailed(history, "3")).toBe(false);
  });
});
