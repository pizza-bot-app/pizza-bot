import { describe, expect, it } from "vitest";
import type { OwnedTodoAccess, Todo } from "@pizza-bot/core";
import { ownedTodoTools } from "./owned-todo-tools.js";

function todo(id: string, overrides: Partial<Todo> = {}): Todo {
  return {
    id,
    title: id,
    notes: "",
    importance: "normal",
    steps: [],
    completed: false,
    threadIds: [],
    owner: "researcher",
    history: [],
    workThreads: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function setup(todos: Todo[]) {
  const calls: unknown[][] = [];
  const access: OwnedTodoAccess = {
    listOwned: (agentId, options) => {
      calls.push(["list", agentId]);
      return todos.filter((item) => item.owner === agentId && (options?.includeCompleted !== false || !item.completed));
    },
    getOwned: (agentId, id) => {
      calls.push(["get", agentId, id]);
      return todos.find((item) => item.id === id && item.owner === agentId);
    },
    updateOwned: (agentId, id, update) => {
      calls.push(["update", agentId, id, update]);
      return todos.find((item) => item.id === id)!;
    },
  };
  const [list_todos, update_todo] = ownedTodoTools(access, "researcher");
  return { list_todos, update_todo, calls };
}

describe("ownedTodoTools", () => {
  it("lists open Todos with clipped text and only the latest timeline entries", async () => {
    const history = Array.from({ length: 6 }, (_, index) => ({
      id: `e${index}`,
      at: "2026-01-01T00:00:00Z",
      kind: "progress" as const,
      actor: "researcher",
      note: `step ${index}`,
    }));
    const { list_todos } = setup([todo("flights", { notes: "x".repeat(1000), history }), todo("old", { completed: true })]);
    const listed = JSON.parse(await list_todos.invoke({}));
    expect(listed).toHaveLength(1);
    expect(listed[0].notes.length).toBeLessThan(400);
    expect(listed[0].timeline.map((event: { note: string }) => event.note)).toEqual(["step 3", "step 4", "step 5"]);

    const full = JSON.parse(await list_todos.invoke({ id: "flights" }));
    expect(full.notes).toHaveLength(1000);
    expect(full.timeline).toHaveLength(6);
  });

  it("reads a completed Todo by id but not one it does not own", async () => {
    const { list_todos } = setup([todo("old", { completed: true }), todo("theirs", { owner: "booker" })]);
    expect(JSON.parse(await list_todos.invoke({ id: "old" })).completed).toBe(true);
    await expect(list_todos.invoke({ id: "theirs" })).rejects.toThrow(/You own no Todo/);
  });

  it("updates as its own agent and requires a note", async () => {
    const { update_todo, calls } = setup([todo("flights")]);
    await update_todo.invoke({ id: "flights", note: "Only nonstop flights.", completed: true });
    expect(calls).toEqual([["update", "researcher", "flights", { note: "Only nonstop flights.", completed: true }]]);
    await expect(update_todo.invoke({ id: "flights", note: " " })).rejects.toThrow();
  });
});
