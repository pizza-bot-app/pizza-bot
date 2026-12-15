import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseGraphSpec, type GraphSpec } from "@pizza-bot/core";
import Database from "better-sqlite3";
import { ThreadStore } from "./threads.js";

const tmpFiles: string[] = [];
const openHandles: Database.Database[] = [];
function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pizza-threads-"));
  tmpFiles.push(dir);
  return path.join(dir, "app.sqlite");
}
function openThreadStore(p: string): ThreadStore {
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  openHandles.push(db);
  return new ThreadStore(db);
}
afterEach(() => {
  for (const db of openHandles.splice(0)) db.close();
  for (const d of tmpFiles.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("ThreadStore: CRUD", () => {
  it("creates a user thread with defaults and round-trips it", () => {
    const s = openThreadStore(tmpDb());
    const t = s.create({ threadId: "th1" });
    expect(t.title).toBe("New conversation");
    expect(t.source).toBe("user");
    expect(t.pinned).toBe(false);
    expect(t.unread).toBe(false);
    expect(t.awaitingAction).toBe(false);
    expect(t.createdAt).toBeTypeOf("string");
    expect(t.parentThreadId).toBeUndefined();
    expect(s.get("th1")).toEqual(t);
    s.close();
  });

  it("records fork parent pointers", () => {
    const s = openThreadStore(tmpDb());
    const fork = s.create({
      threadId: "fork1",
      title: "branch",
      source: "fork",
      parentThreadId: "th1",
      parentCheckpointId: "chk_abc",
    });
    expect(fork.source).toBe("fork");
    expect(fork.parentThreadId).toBe("th1");
    expect(fork.parentCheckpointId).toBe("chk_abc");
    expect(s.get("fork1")?.parentCheckpointId).toBe("chk_abc");
    s.close();
  });

  it("round-trips and clears folder membership", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1", folderId: "projects" });
    expect(s.get("th1")?.folderId).toBe("projects");
    expect(s.update("th1", { folderId: "research" })?.folderId).toBe("research");
    expect(s.update("th1", { folderId: null })?.folderId).toBeUndefined();
  });

  it("ensure() is idempotent — creates once, returns existing after", () => {
    const s = openThreadStore(tmpDb());
    const a = s.ensure({ threadId: "th1", title: "first" });
    const b = s.ensure({ threadId: "th1", title: "ignored second title" });
    expect(b.title).toBe("first");
    expect(a).toEqual(b);
    expect(s.list()).toHaveLength(1);
    s.close();
  });

  it("lists pinned-first then newest-updated", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "a", createdAt: "2026-01-01T00:00:00Z" });
    s.create({ threadId: "b", createdAt: "2026-02-01T00:00:00Z" });
    s.create({ threadId: "c", pinned: true, createdAt: "2026-01-15T00:00:00Z" });
    expect(s.list().map((t) => t.threadId)).toEqual(["c", "b", "a"]);
    s.close();
  });

  it("patches metadata without changing activity recency", () => {
    const s = openThreadStore(tmpDb());
    const t = s.create({ threadId: "th1", createdAt: "2020-01-01T00:00:00.000Z" });
    const upd = s.update("th1", { title: "renamed", pinned: true });
    expect(upd?.title).toBe("renamed");
    expect(upd?.pinned).toBe(true);
    expect(upd?.createdAt).toBe(t.createdAt);
    expect(upd?.lastActivityAt).toBe(t.lastActivityAt);
    expect(s.update("missing", { title: "x" })).toBeUndefined();
    s.close();
  });

  it("advances activity recency only when touched", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "older", createdAt: "2026-01-01T00:00:00.000Z" });
    s.create({ threadId: "newer", createdAt: "2026-02-01T00:00:00.000Z" });

    s.update("older", { unread: true, awaitingAction: true });
    expect(s.list().map((thread) => thread.threadId)).toEqual(["newer", "older"]);

    s.touch("older");
    expect(s.list().map((thread) => thread.threadId)).toEqual(["older", "newer"]);
    s.close();
  });

  it("round-trips the unread flag through update/get/list", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1" });
    expect(s.update("th1", { unread: true })?.unread).toBe(true);
    expect(s.get("th1")?.unread).toBe(true);
    expect(s.list()[0]?.unread).toBe(true);
    expect(s.update("th1", { unread: false })?.unread).toBe(false);
    expect(s.get("th1")?.unread).toBe(false);
    s.close();
  });

  it("round-trips the awaiting-action flag through update/get/list", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1" });
    expect(s.update("th1", { awaitingAction: true })?.awaitingAction).toBe(true);
    expect(s.get("th1")?.awaitingAction).toBe(true);
    expect(s.list()[0]?.awaitingAction).toBe(true);
    expect(s.update("th1", { awaitingAction: false })?.awaitingAction).toBe(false);
    expect(s.get("th1")?.awaitingAction).toBe(false);
    s.close();
  });

  it("snoozes a waiting thread and drops the snooze once it stops waiting", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1" });
    s.update("th1", { awaitingAction: true });
    const until = "2030-01-01T09:00:00.000Z";
    expect(s.update("th1", { snoozedUntil: until })?.snoozedUntil).toBe(until);
    expect(s.get("th1")?.snoozedUntil).toBe(until);
    expect(s.list()[0]?.snoozedUntil).toBe(until);
    expect(s.update("th1", { snoozedUntil: null })?.snoozedUntil).toBeUndefined();
    s.update("th1", { snoozedUntil: until });
    expect(s.update("th1", { awaitingAction: false })?.snoozedUntil).toBeUndefined();
    expect(s.update("th1", { snoozedUntil: until })?.snoozedUntil).toBeUndefined();
    s.close();
  });

  it("pins and updates a conversation model", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1", modelId: "bedrock:sonnet" });
    expect(s.get("th1")?.modelId).toBe("bedrock:sonnet");
    expect(s.update("th1", { modelId: "openai:gpt-5" })?.modelId).toBe("openai:gpt-5");
    expect(s.list()[0]?.modelId).toBe("openai:gpt-5");
    s.close();
  });

  it("publishes thread metadata changes", () => {
    const s = openThreadStore(tmpDb());
    const changes: Array<{ type: string; threadId: string }> = [];
    const unsubscribe = s.subscribe((change) => changes.push(change));

    s.create({ threadId: "th1" });
    s.update("th1", { awaitingAction: true });
    s.touch("th1");
    s.delete("th1");
    unsubscribe();
    s.create({ threadId: "th2" });

    expect(changes).toEqual([
      { type: "upsert", threadId: "th1" },
      { type: "upsert", threadId: "th1" },
      { type: "upsert", threadId: "th1" },
      { type: "delete", threadId: "th1" },
    ]);
    s.close();
  });

  it("deletes and reports whether a row was removed", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1" });
    expect(s.delete("th1")).toBe(true);
    expect(s.get("th1")).toBeUndefined();
    expect(s.delete("th1")).toBe(false);
    s.close();
  });

  it("survives reopen (durable source of truth)", () => {
    const file = tmpDb();
    const db1 = new Database(file);
    db1.pragma("journal_mode = WAL");
    new ThreadStore(db1).create({ threadId: "th1", title: "persisted", source: "fork", parentThreadId: "p" });
    db1.close();
    const s2 = openThreadStore(file);
    const t = s2.get("th1");
    expect(t?.title).toBe("persisted");
    expect(t?.parentThreadId).toBe("p");
  });

  it("adds folder membership to databases created before folders existed", () => {
    const file = tmpDb();
    const db = new Database(file);
    db.exec(`
      CREATE TABLE threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        parent_thread_id TEXT,
        parent_checkpoint_id TEXT,
        source TEXT NOT NULL DEFAULT 'user',
        pinned INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0,
        awaiting_action INTEGER NOT NULL DEFAULT 0,
        model_id TEXT,
        created_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        last_message TEXT,
        last_message_role TEXT
      );
      INSERT INTO threads (
        thread_id, title, source, created_at, last_activity_at
      ) VALUES (
        'legacy', 'Existing conversation', 'user', '2026-01-01', '2026-01-01'
      );
    `);
    db.close();

    const store = openThreadStore(file);
    expect(store.get("legacy")?.title).toBe("Existing conversation");
    expect(store.update("legacy", { folderId: "projects" })?.folderId).toBe("projects");
    expect(store.get("legacy")?.graphId).toBeUndefined();
    expect(store.create({ threadId: "run", graphId: "triage" }).graphId).toBe("triage");
    expect(store.update("run", { title: "Triage run" })?.graphId).toBe("triage");
    expect(store.graphSpec("run")).toBeUndefined();
    store.pinGraphSpec("run", graphSpec("Triage"));
    expect(store.graphSpec("run")?.name).toBe("Triage");
    expect(store.get("legacy")?.agentId).toBeUndefined();
    expect(store.create({ threadId: "agent", agentId: "researcher" }).agentId).toBe("researcher");
  });
});

function graphSpec(name: string): GraphSpec {
  const parsed = parseGraphSpec({
    id: "triage",
    name,
    nodes: [{ id: "greet", type: "transform", set: { text: "hi" } }],
    edges: [{ from: "start", to: "greet" }, { from: "greet", to: "end" }],
  });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.spec;
}

describe("ThreadStore: graph run specs", () => {
  it("keeps the first spec pinned to a run, across updates and reopening", () => {
    const file = tmpDb();
    const first = openThreadStore(file);
    first.create({ threadId: "run", graphId: "triage" });
    first.pinGraphSpec("run", graphSpec("Original"));
    first.pinGraphSpec("run", graphSpec("Edited"));
    first.update("run", { title: "Renamed" });
    expect(openThreadStore(file).graphSpec("run")).toEqual(graphSpec("Original"));
  });

  it("keeps the spec out of the thread records clients poll", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "run", graphId: "triage" });
    s.pinGraphSpec("run", graphSpec("Original"));
    expect(Object.keys(s.get("run")!)).not.toContain("graphSpec");
    expect(JSON.stringify(s.list())).not.toContain("Original");
  });
});

describe("ThreadStore: agent threads", () => {
  it("keeps a thread's agent fixed across updates", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "th1", agentId: "researcher" });
    s.update("th1", { title: "Renamed", pinned: true });
    expect(s.get("th1")).toMatchObject({ agentId: "researcher", title: "Renamed", pinned: true });
    expect(s.get("th1")?.agentHome).toBeUndefined();
  });

  it("finds an agent's single home thread", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "chat", agentId: "researcher" });
    expect(s.agentHome("researcher")).toBeUndefined();
    s.create({ threadId: "home", agentId: "researcher", agentHome: true, pinned: true });
    expect(s.agentHome("researcher")).toMatchObject({ threadId: "home", agentHome: true, pinned: true });
    expect(() => s.create({ threadId: "home2", agentId: "researcher", agentHome: true })).toThrow();
    expect(s.agentHome("writer")).toBeUndefined();
  });

  it("ignores a home flag without an agent", () => {
    const s = openThreadStore(tmpDb());
    expect(s.create({ threadId: "th1", agentHome: true }).agentHome).toBeUndefined();
    expect(s.get("th1")?.agentHome).toBeUndefined();
  });
});

describe("ThreadStore: background threads", () => {
  it("keeps a check-in thread out of the Inbox list until it awaits the user", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "bg", agentId: "researcher", background: true, todoId: "todo-1" });
    s.create({ threadId: "chat" });
    expect(s.list().map((t) => t.threadId)).toEqual(["chat"]);
    expect(s.get("bg")).toMatchObject({ background: true, todoId: "todo-1", agentId: "researcher" });

    s.update("bg", { awaitingAction: true });
    expect(s.list().map((t) => t.threadId).sort()).toEqual(["bg", "chat"]);
  });

  it("lists a Todo's work threads newest first", () => {
    const s = openThreadStore(tmpDb());
    s.create({ threadId: "first", graphId: "filer", background: true, todoId: "todo-1" });
    s.create({ threadId: "other", graphId: "filer", background: true, todoId: "todo-2" });
    s.create({ threadId: "second", agentId: "researcher", background: true, todoId: "todo-1" });
    expect(s.listByTodo("todo-1").map((t) => t.threadId)).toEqual(["second", "first"]);
  });
});

