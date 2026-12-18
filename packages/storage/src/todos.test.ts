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
  it("lists each Todo's events from its second-latest check-in on, and every work thread", () => {
    const s = store();
    const todo = s.create({ title: "Compare flights" });
    s.appendEvent(todo.id, { kind: "comment", actor: "user", note: "early" });
    s.appendEvent(todo.id, { kind: "check-in", actor: "researcher", threadId: "t1", reason: "assigned" });
    s.appendEvent(todo.id, { kind: "progress", actor: "researcher", note: "old" });
    s.appendEvent(todo.id, { kind: "check-in", actor: "booker", threadId: "t2", reason: "assigned" });
    s.appendEvent(todo.id, { kind: "comment", actor: "user", note: "middle" });
    s.appendEvent(todo.id, { kind: "check-in", actor: "booker", threadId: "t2", reason: "comment" });
    s.appendEvent(todo.id, { kind: "comment", actor: "user", note: "latest" });
    const aged = s.create({ title: "Book the venue" });
    s.appendEvent(aged.id, { kind: "failed", actor: "researcher", threadId: "t3", note: "older" });
    s.appendEvent(aged.id, { kind: "failed", actor: "researcher", threadId: "t3", note: "newest" });
    for (let i = 0; i < 3; i++) s.appendEvent(aged.id, { kind: "check-in", actor: "researcher", threadId: "t3", reason: "cron" });
    expect(s.list().find((t) => t.id === aged.id)!.history.map((e) => e.note ?? e.kind)).toEqual(["newest", "check-in", "check-in"]);
    const chatty = s.create({ title: "Plan the offsite" });
    s.appendEvent(chatty.id, { kind: "check-in", actor: "researcher", threadId: "t4", reason: "assigned" });
    s.appendEvent(chatty.id, { kind: "notified", actor: "researcher", threadId: "t4", note: "update" });
    for (let i = 0; i < 150; i++) s.appendEvent(chatty.id, { kind: "comment", actor: "user", note: `c${i}` });
    const capped = s.list().find((t) => t.id === chatty.id)!.history;
    expect(capped.length).toBe(102);
    expect(capped.slice(0, 2).map((e) => e.kind)).toEqual(["check-in", "notified"]);
    expect(capped.at(-1)!.note).toBe("c149");
    const mine = s.create({ title: "Pack" });
    for (let i = 0; i < 150; i++) s.appendEvent(mine.id, { kind: "comment", actor: "user", note: `m${i}` });
    expect(s.list().find((t) => t.id === mine.id)!.history.length).toBe(100);
    expect(s.get(mine.id)!.history.length).toBe(150);
    const untouched = s.create({ title: "Renew passport" });
    s.appendEvent(untouched.id, { kind: "comment", actor: "user", note: "only" });

    const listed = s.list().find((t) => t.id === todo.id)!;
    expect(listed.history.map((e) => e.note ?? e.kind)).toEqual(["check-in", "middle", "check-in", "latest"]);
    expect(s.get(todo.id)!.history.length).toBeGreaterThan(listed.history.length);
    expect(s.list().find((t) => t.id === untouched.id)!.history.map((e) => e.note)).toContain("only");
    const threads = [
      { threadId: "t1", agentId: "researcher" },
      { threadId: "t2", agentId: "booker" },
    ];
    expect(listed.workThreads).toEqual(threads);
    expect(s.get(todo.id)!.workThreads).toEqual(threads);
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

  it("returns a Todo owned by a graph to the user when it opens", () => {
    const appDb = openAppDatabase(":memory:");
    open.push(appDb);
    const todo = appDb.todos.create({ title: "File expenses" });
    appDb.db.prepare("UPDATE todos SET owner = 'graph:filer', background_thread_id = 'run-1' WHERE todo_id = ?").run(todo.id);
    const reopened = new TodoStore(appDb.db);
    expect(reopened.get(todo.id)).toMatchObject({ title: "File expenses" });
    expect(reopened.get(todo.id)!.owner).toBeUndefined();
    expect(reopened.get(todo.id)!.backgroundThreadId).toBeUndefined();
  });

  it("returns undefined when updating a missing Todo", () => {
    expect(store().update("missing", { title: "x" })).toBeUndefined();
  });

  describe("ownership and timeline", () => {
    it("records assignment, reassignment, and unassignment, and resets the background thread", () => {
      const s = store(ticking());
      const todo = s.create({ title: "Research flights" });
      expect(todo.history).toEqual([]);

      s.setOwner(todo.id, "researcher", { actor: "user" });
      s.setBackgroundThread(todo.id, "bg-1");
      expect(s.forBackgroundThread("bg-1")?.id).toBe(todo.id);

      const reassigned = s.setOwner(todo.id, "booker", { actor: "user" })!;
      expect(reassigned.owner).toBe("booker");
      expect(reassigned.backgroundThreadId).toBeUndefined();
      expect(s.forBackgroundThread("bg-1")).toBeUndefined();

      const cleared = s.setOwner(todo.id, null, { actor: "user" })!;
      expect(cleared.owner).toBeUndefined();
      expect(cleared.history.map((event) => [event.kind, event.actor, event.agentId, event.note])).toEqual([
        ["assigned", "user", "researcher", undefined],
        ["assigned", "user", "booker", undefined],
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

    it("clears unread when the Todo changes hands, and when a patch says so", () => {
      const s = store();
      const todo = s.create({ title: "a" });
      s.setOwner(todo.id, "researcher", { actor: "user" });
      s.setUnread(todo.id, true);
      expect(s.update(todo.id, { unread: false })!.unread).toBeFalsy();
      s.setUnread(todo.id, true);
      expect(s.setOwner(todo.id, "booker", { actor: "user" })!.unread).toBeFalsy();
    });

    it("forgets a deleted work thread as the Todo's current one", () => {
      const s = store();
      const todo = s.create({ title: "a" });
      s.setOwner(todo.id, "researcher", { actor: "user" });
      s.setBackgroundThread(todo.id, "bg-1");
      s.forgetThread("bg-1");
      expect(s.get(todo.id)!.backgroundThreadId).toBeUndefined();
    });

    it("records no event for lifting a snooze that is not set", () => {
      const s = store();
      const todo = s.create({ title: "a" });
      expect(s.setSnooze(todo.id, null, { actor: "user" })!.history).toEqual([]);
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

