import { afterEach, describe, expect, it } from "vitest";
import { openAppDatabase, type AppDatabase } from "./app-db.js";
import { TodoStore } from "./todos.js";

const open: AppDatabase[] = [];

function store(clock?: () => string): TodoStore {
  const appDb = openAppDatabase(":memory:");
  open.push(appDb);
  return clock ? new TodoStore(appDb.db, clock) : appDb.todos;
}

function ticking(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
}

afterEach(() => {
  for (const appDb of open.splice(0)) appDb.close();
});

describe("TodoStore", () => {
  it("numbers the check-ins of a database that predates the session column", () => {
    const appDb = openAppDatabase(":memory:");
    open.push(appDb);
    const todos = new TodoStore(appDb.db, ticking());
    const todo = todos.create({ title: "Old" });
    for (const threadId of ["bg-1", "bg-2", "bg-1"]) {
      todos.appendEvent(todo.id, { kind: "check-in", actor: "researcher", threadId, reason: "cron" });
    }
    appDb.db.exec("ALTER TABLE todo_events DROP COLUMN session");
    const reopened = new TodoStore(appDb.db, ticking());
    expect(reopened.get(todo.id)!.history.map((e) => e.session)).toEqual([0, 0, 1]);
  });

  it("numbers each check-in on its thread past the history window", () => {
    const todos = store(ticking());
    const todo = todos.create({ title: "Weekly" });
    for (let i = 0; i < 40; i++) {
      todos.appendEvent(todo.id, { kind: "check-in", actor: "researcher", threadId: "bg-1", reason: "cron" });
      todos.appendEvent(todo.id, { kind: "progress", actor: "researcher", threadId: "bg-1", note: `${i}` });
      todos.appendEvent(todo.id, { kind: "notified", actor: "researcher", threadId: "bg-1", note: `${i}` });
    }
    const checkIns = (events: readonly { kind: string; session?: number }[]) =>
      events.filter((e) => e.kind === "check-in").map((e) => e.session);
    const loaded = todos.get(todo.id)!;
    expect(checkIns(loaded.history).at(-1)).toBe(39);
    expect(checkIns(todos.list()[0]!.history)).toEqual(checkIns(loaded.history));
    expect(checkIns(todos.historyBefore(todo.id, loaded.history[0]!.id, 200)!.events)[0]).toBe(0);
    expect(loaded.history.find((e) => e.kind === "progress")).not.toHaveProperty("session");
  });

  it("carries the newest events in a window and pages the older ones", () => {
    const todos = store(ticking());
    const todo = todos.create({ title: "Long-running" });
    const other = todos.create({ title: "Short" });
    for (let i = 0; i < 130; i++) todos.appendEvent(todo.id, { kind: "progress", actor: "researcher", note: `${i}` });
    todos.appendEvent(other.id, { kind: "comment", actor: "user", note: "hi" });
    const listed = todos.list().find((t) => t.id === todo.id)!;
    expect(listed.history).toHaveLength(100);
    expect(listed.history[0]!.note).toBe("30");
    expect(listed.history.at(-1)!.note).toBe("129");
    expect(listed.earlierHistory).toBe(true);
    expect(todos.get(todo.id)!.history.map((e) => e.note)).toEqual(listed.history.map((e) => e.note));
    expect(todos.list().find((t) => t.id === other.id)).not.toHaveProperty("earlierHistory");

    const page = todos.historyBefore(todo.id, listed.history[0]!.id, 25)!;
    expect(page.events.map((e) => e.note)).toEqual(Array.from({ length: 25 }, (_, i) => `${i + 5}`));
    expect(page.more).toBe(true);
    const last = todos.historyBefore(todo.id, page.events[0]!.id, 25)!;
    expect(last.events.map((e) => e.note)).toEqual(["0", "1", "2", "3", "4"]);
    expect(last.more).toBe(false);
    expect(todos.historyBefore(todo.id, "missing", 25)).toBeUndefined();
  });

  it("counts handoffs since the user last assigned the Todo, past the history window", () => {
    const todos = store(ticking());
    const todo = todos.create({ title: "Handed around" });
    todos.setOwner(todo.id, "a1", { actor: "user" });
    todos.setOwner(todo.id, "a2", { actor: "a1", note: "next" });
    for (let i = 0; i < 120; i++) todos.appendEvent(todo.id, { kind: "progress", actor: "a2", note: `${i}` });
    todos.setOwner(todo.id, "a3", { actor: "a2", note: "next" });
    expect(todos.handoffsSinceUserAssigned(todo.id).map((e) => e.actor)).toEqual(["a1", "a2"]);
    todos.setOwner(todo.id, "a1", { actor: "user" });
    expect(todos.handoffsSinceUserAssigned(todo.id)).toEqual([]);
  });

  it("creates a plain to-do with defaults", () => {
    const todo = store().create({ title: "Buy flour" });
    expect(todo).toMatchObject({
      title: "Buy flour",
      notes: "",
      importance: "normal",
      steps: [],
      completed: false,
      threadIds: [],
    });
    expect(todo.dueDate).toBeUndefined();
    expect(todo.completedAt).toBeUndefined();
  });

  it("lists incomplete first, newest first within each group", () => {
    const s = store(ticking());
    const a = s.create({ title: "a" });
    const b = s.create({ title: "b" });
    const c = s.create({ title: "c" });
    s.update(c.id, { completed: true });
    expect(s.list().map((t) => t.title)).toEqual(["b", "a", "c"]);
    expect(s.list({ includeCompleted: false }).map((t) => t.id)).toEqual([b.id, a.id]);
  });

  it("stamps completedAt on completion, keeps it on later edits, and clears it on reopen", () => {
    const s = store(ticking());
    const todo = s.create({ title: "Ship it" });
    const done = s.update(todo.id, { completed: true })!;
    expect(done.completedAt).toBeDefined();
    expect(s.update(todo.id, { notes: "shipped" })!.completedAt).toBe(done.completedAt);
    const reopened = s.update(todo.id, { completed: false })!;
    expect(reopened.completed).toBe(false);
    expect(reopened.completedAt).toBeUndefined();
  });

  it("sets and clears the due date", () => {
    const s = store();
    const todo = s.create({ title: "Taxes", dueDate: "2026-04-15" });
    expect(todo.dueDate).toBe("2026-04-15");
    expect(s.update(todo.id, { importance: "high" })!.dueDate).toBe("2026-04-15");
    expect(s.update(todo.id, { dueDate: null })!.dueDate).toBeUndefined();
  });

  it("replaces steps, keeping the ids it repeats and minting the rest", () => {
    const s = store();
    const todo = s.create({ title: "Trip", steps: [{ title: "Book flight" }, { title: "Pack" }] });
    const [flight, pack] = todo.steps;
    const updated = s.update(todo.id, {
      steps: [
        { id: pack!.id, title: "Pack bags", completed: true },
        { id: "made-up", title: "Water plants" },
        { id: pack!.id, title: "Duplicate" },
      ],
    })!;
    expect(updated.steps[0]).toEqual({ id: pack!.id, title: "Pack bags", completed: true });
    expect(updated.steps[1]!.id).not.toBe("made-up");
    expect(updated.steps[2]!.id).not.toBe(pack!.id);
    expect(updated.steps.map((step) => step.id)).not.toContain(flight!.id);
  });

  it("links threads once, in link order, and unlinks them", () => {
    const s = store(ticking());
    const todo = s.create({ title: "Reply", threadIds: ["th1", "th1"] });
    expect(todo.threadIds).toEqual(["th1"]);
    s.linkThread(todo.id, "th2");
    s.linkThread(todo.id, "th1");
    expect(s.get(todo.id)!.threadIds).toEqual(["th1", "th2"]);
    expect(s.unlinkThread(todo.id, "th1")!.threadIds).toEqual(["th2"]);
    expect(s.linkThread("missing", "th1")).toBeUndefined();
  });

  it("forgets a deleted thread without deleting its Todos", () => {
    const s = store();
    const a = s.create({ title: "a", threadIds: ["gone", "kept"] });
    const b = s.create({ title: "b", threadIds: ["gone"] });
    s.forgetThread("gone");
    expect(s.get(a.id)!.threadIds).toEqual(["kept"]);
    expect(s.get(b.id)!.threadIds).toEqual([]);
  });

  it("drops a forgotten thread from timeline events", () => {
    const s = store();
    const todo = s.create({ title: "a" });
    s.appendEvent(todo.id, { kind: "check-in", actor: "researcher", threadId: "gone", reason: "cron" });
    s.appendEvent(todo.id, { kind: "check-in", actor: "researcher", threadId: "kept", reason: "cron" });
    s.forgetThread("gone");
    expect(s.get(todo.id)!.history.map((event) => event.threadId)).toEqual([undefined, "kept"]);
  });

  it("deletes a Todo with its links", () => {
    const s = store();
    const todo = s.create({ title: "a", threadIds: ["th1"] });
    expect(s.delete(todo.id)).toBe(true);
    expect(s.get(todo.id)).toBeUndefined();
    expect(s.delete(todo.id)).toBe(false);
    expect(s.create({ title: "b", threadIds: ["th1"] }).threadIds).toEqual(["th1"]);
  });

  it("notifies subscribers on changes, not on no-op links", () => {
    const s = store();
    let changes = 0;
    const unsubscribe = s.subscribe(() => changes++);
    const todo = s.create({ title: "a" });
    s.update(todo.id, { title: "b" });
    s.linkThread(todo.id, "th1");
    s.linkThread(todo.id, "th1");
    s.unlinkThread(todo.id, "missing");
    s.forgetThread("missing");
    s.delete(todo.id);
    unsubscribe();
    s.create({ title: "c" });
    expect(changes).toBe(4);
  });

  it("returns undefined when updating a missing Todo", () => {
    expect(store().update("missing", { title: "x" })).toBeUndefined();
  });

  describe("ownership and timeline", () => {
    it("records assignment, handoff, and unassignment, and resets the background thread", () => {
      const s = store(ticking());
      const todo = s.create({ title: "Research flights" });
      expect(todo.history).toEqual([]);

      s.setOwner(todo.id, "researcher", { actor: "user" });
      s.setBackgroundThread(todo.id, "bg-1");
      expect(s.forBackgroundThread("bg-1")?.id).toBe(todo.id);

      const handed = s.setOwner(todo.id, "booker", { actor: "researcher", note: "Found options; book one." })!;
      expect(handed.owner).toBe("booker");
      expect(handed.backgroundThreadId).toBeUndefined();
      expect(s.forBackgroundThread("bg-1")).toBeUndefined();

      const cleared = s.setOwner(todo.id, null, { actor: "user" })!;
      expect(cleared.owner).toBeUndefined();
      expect(cleared.history.map((event) => [event.kind, event.actor, event.agentId, event.note])).toEqual([
        ["assigned", "user", "researcher", undefined],
        ["assigned", "researcher", "booker", "Found options; book one."],
        ["unassigned", "user", undefined, undefined],
      ]);
    });

    it("does not record an assignment to the current owner", () => {
      const s = store();
      const todo = s.create({ title: "a" });
      s.setOwner(todo.id, "researcher", { actor: "user" });
      expect(s.setOwner(todo.id, "researcher", { actor: "user" })!.history).toHaveLength(1);
      expect(s.setOwner("missing", "researcher", { actor: "user" })).toBeUndefined();
    });

    it("records completion and reopening with their actor", () => {
      const s = store(ticking());
      const todo = s.create({ title: "a" });
      s.update(todo.id, { completed: true }, "researcher");
      s.update(todo.id, { notes: "x" }, "researcher");
      const reopened = s.update(todo.id, { completed: false })!;
      expect(reopened.history.map((event) => [event.kind, event.actor])).toEqual([
        ["completed", "researcher"],
        ["reopened", "user"],
      ]);
    });

    it("appends events and deletes them with the Todo", () => {
      const s = store(ticking());
      const todo = s.create({ title: "a" });
      const event = s.appendEvent(todo.id, { kind: "check-in", actor: "researcher", threadId: "bg", reason: "cron" });
      expect(event).toMatchObject({ kind: "check-in", threadId: "bg", reason: "cron" });
      expect(s.get(todo.id)!.history).toEqual([event]);
      expect(s.appendEvent("missing", { kind: "progress", actor: "user" })).toBeUndefined();
      s.delete(todo.id);
      const again = s.create({ title: "b" });
      expect(again.history).toEqual([]);
    });
  });

  describe("refinements", () => {
    it("stores a graph owner apart from an agent owner", () => {
      const s = store();
      const todo = s.create({ title: "Triage" });
      const graphOwned = s.setOwner(todo.id, "graph:triage", { actor: "researcher", note: "Routine" })!;
      expect(graphOwned.ownerGraph).toBe("triage");
      expect(graphOwned.owner).toBeUndefined();
      expect(graphOwned.history.at(-1)).toMatchObject({ kind: "assigned", agentId: "graph:triage" });
      expect(s.setOwner(todo.id, "graph:triage", { actor: "user" })!.history).toHaveLength(1);
    });

    it("snoozes and lifts the snooze on the timeline, and a new owner starts unsnoozed", () => {
      const s = store(ticking());
      const todo = s.create({ title: "a" });
      s.setOwner(todo.id, "researcher", { actor: "user" });
      const snoozed = s.setSnooze(todo.id, "2026-12-01T09:00:00.000Z", { actor: "researcher", note: "Fares update Monday" })!;
      expect(snoozed.snoozedUntil).toBe("2026-12-01T09:00:00.000Z");
      expect(snoozed.history.at(-1)).toMatchObject({
        kind: "snoozed",
        note: "until 2026-12-01T09:00:00.000Z: Fares update Monday",
      });
      expect(s.setSnooze(todo.id, null, { actor: "user" })!.snoozedUntil).toBeUndefined();
      s.setSnooze(todo.id, "2026-12-01T09:00:00.000Z", { actor: "user" });
      expect(s.setOwner(todo.id, "booker", { actor: "researcher" })!.snoozedUntil).toBeUndefined();
    });

    it("marks a Todo unread until the user opens it", () => {
      const s = store(ticking());
      const a = s.create({ title: "a" });
      expect(s.get(a.id)!.unread).toBeUndefined();
      s.setUnread(a.id, true);
      expect(s.get(a.id)!.unread).toBe(true);
      s.update(a.id, { title: "b" });
      expect(s.get(a.id)!.unread).toBe(true);
      s.setUnread(a.id, false);
      expect(s.get(a.id)!.unread).toBeUndefined();
    });

    it("counts notifications by actor since a time", () => {
      const s = store(ticking());
      const a = s.create({ title: "a" });
      s.appendEvent(a.id, { kind: "notified", actor: "researcher", threadId: "work" });
      s.appendEvent(a.id, { kind: "notified", actor: "researcher", threadId: "work" });
      s.appendEvent(a.id, { kind: "notified", actor: "booker", threadId: "work" });
      expect(s.countEvents("notified", "researcher", "2026-01-01T00:00:00.000Z")).toBe(2);
      expect(s.countEvents("notified", "researcher", "2027-01-01T00:00:00.000Z")).toBe(0);
    });

    it("caps linked threads", () => {
      const s = store();
      const todo = s.create({ title: "a", threadIds: Array.from({ length: 50 }, (_, i) => `th${i}`) });
      expect(s.linkThread(todo.id, "one-more")!.threadIds).toHaveLength(50);
      expect(s.linkThread(todo.id, "th3")!.threadIds).toHaveLength(50);
    });
  });
});

