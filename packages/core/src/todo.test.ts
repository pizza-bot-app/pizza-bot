import { describe, expect, it } from "vitest";
import {
  eventsSinceLastCheckIn,
  isTodoDueDate,
  todoCommentSchema,
  todoCreateSchema,
  todoPatchSchema,
  type TodoEvent,
} from "./todo.js";
import { pizzaBotSystemPrompt, PIZZA_BOT_TODO_PROMPT } from "./agent.js";

describe("isTodoDueDate", () => {
  it("accepts real calendar dates only", () => {
    expect(isTodoDueDate("2028-02-29")).toBe(true);
    expect(isTodoDueDate("2026-02-29")).toBe(false);
    expect(isTodoDueDate("2026-13-01")).toBe(false);
    expect(isTodoDueDate("2026-1-01")).toBe(false);
    expect(isTodoDueDate("2026-01-01T00:00:00Z")).toBe(false);
    expect(isTodoDueDate("0002-11-26")).toBe(false);
    expect(isTodoDueDate("3000-01-01")).toBe(false);
  });
});

describe("Todo schemas", () => {
  it("trims titles and rejects blank ones", () => {
    expect(todoCreateSchema.parse({ title: "  Call mom " }).title).toBe("Call mom");
    expect(todoCreateSchema.safeParse({ title: "   " }).success).toBe(false);
    expect(todoPatchSchema.safeParse({ title: "" }).success).toBe(false);
  });

  it("lets a patch clear the due date but not set a malformed one", () => {
    expect(todoPatchSchema.parse({ dueDate: null }).dueDate).toBeNull();
    expect(todoPatchSchema.safeParse({ dueDate: "tomorrow" }).success).toBe(false);
  });
});

describe("Todo prompt guidance", () => {
  it("appears only when the Todo tools are registered", () => {
    expect(pizzaBotSystemPrompt({ memories: false, subagents: false, todos: true })).toContain(PIZZA_BOT_TODO_PROMPT);
    expect(pizzaBotSystemPrompt({ memories: false, subagents: false })).not.toContain(PIZZA_BOT_TODO_PROMPT);
  });
});

describe("eventsSinceLastCheckIn", () => {
  const event = (id: string, kind: TodoEvent["kind"]): TodoEvent => ({ id, at: "", kind, actor: "researcher" });

  it("returns what followed the newest check-in, or everything before the first", () => {
    expect(eventsSinceLastCheckIn([event("1", "comment")]).map((e) => e.id)).toEqual(["1"]);
    const history = [event("1", "comment"), event("2", "check-in"), event("3", "comment")];
    expect(eventsSinceLastCheckIn(history).map((e) => e.id)).toEqual(["3"]);
  });

  it("reaches past one cut-off check-in, not two", () => {
    const once = [event("1", "comment"), event("2", "check-in"), event("3", "check-in"), event("4", "interrupted")];
    expect(eventsSinceLastCheckIn(once).map((e) => e.id)).toEqual(["3", "4"]);
    const twice = [event("1", "comment"), event("2", "check-in"), event("3", "interrupted"), event("4", "check-in"), event("5", "interrupted")];
    expect(eventsSinceLastCheckIn(twice).map((e) => e.id)).toEqual(["3", "4", "5"]);
  });
});

describe("todo comment and patch schemas", () => {
  it("trims a comment and refuses an empty one", () => {
    expect(todoCommentSchema.safeParse({ text: "   " }).success).toBe(false);
    expect(todoCommentSchema.safeParse({ text: "Use the blue folder." }).success).toBe(true);
  });

  it("only lets a patch mark a Todo read", () => {
    expect(todoPatchSchema.safeParse({ unread: false }).success).toBe(true);
    expect(todoPatchSchema.safeParse({ unread: true }).success).toBe(false);
  });
});
