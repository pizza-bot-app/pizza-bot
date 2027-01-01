import { describe, expect, it } from "vitest";
import {
  emptyInboxMessage,
  filterAfterCollapsingFolders,
  inboxThreads,
  isUnfiled,
  isWaiting,
  mergeThreadRows,
  nextWaitingThread,
  resolveFoldersExpanded,
  todoIdOfRow,
  todoRow,
  waitingReason,
} from "./inbox-views.js";
import type { ThreadInfo } from "@/api-client";

const base = { createdAt: "2026-01-01T00:00:00Z", title: "Thread" };
const rows = [
  { ...base, threadId: "chat", awaitingAction: false, unread: true },
  { ...base, threadId: "filed", awaitingAction: true, unread: false, folderId: "work" },
  { ...base, threadId: "work-thread", awaitingAction: true, unread: true, background: true as const, folderId: "work" },
  { ...base, threadId: "quiet-work", awaitingAction: false, unread: false, background: true as const },
  { ...base, threadId: "draft", awaitingAction: false, unread: false, createdAt: "", title: "New conversation" },
];
const ids = (filter: Parameters<typeof inboxThreads>[1], active?: string) =>
  inboxThreads(rows, filter, active).map((row) => row.threadId);

describe("inboxThreads", () => {
  it("lists conversations waiting on the user in the Waiting view, leaving work threads to their Todo row", () => {
    expect(ids("waiting")).toEqual(["filed"]);
  });

  it("never lists a work thread, even while it waits or is open", () => {
    expect(ids("all")).not.toContain("work-thread");
    expect(ids("all", "quiet-work")).not.toContain("quiet-work");
    expect(ids("folder:work")).toEqual(["filed"]);
    expect(ids("unfiled")).not.toContain("filed");
  });

  it("keeps a snoozed thread out of Waiting until the snooze passes", () => {
    const snoozed = [{ ...base, threadId: "s", awaitingAction: true, unread: false, snoozedUntil: "2030-01-01T00:00:00Z" }];
    expect(inboxThreads(snoozed, "waiting", null, Date.parse("2029-12-31T00:00:00Z"))).toEqual([]);
    expect(inboxThreads(snoozed, "waiting", null, Date.parse("2030-01-02T00:00:00Z"))).toHaveLength(1);
    expect(inboxThreads(snoozed, "all")).toHaveLength(1);
  });

  it("lists an unsent draft only while it is open", () => {
    expect(ids("all")).not.toContain("draft");
    expect(ids("all", "draft")).toContain("draft");
  });
});

describe("waitingReason", () => {
  it("names what each kind of waiting thread needs", () => {
    expect(waitingReason({ awaitingAction: false })).toBeUndefined();
    expect(waitingReason({ awaitingAction: true, background: true })).toBe("Asked you a question");
    expect(waitingReason({ awaitingAction: true, graphId: "g" })).toBe("Needs your decision");
    expect(waitingReason({ awaitingAction: true })).toBe("Waiting for your answer");
  });
});

describe("mergeThreadRows", () => {
  const listed = [
    { threadId: "chat", title: "Chat", source: "user", pinned: false, unread: false, awaitingAction: false, createdAt: "", lastActivityAt: "" },
  ] as ThreadInfo[];

  it("keeps an answered work thread out of All after the server stops listing it", () => {
    const merged = mergeThreadRows(listed, ["chat", "work", "draft"], new Map([["work", "Compare flights"]]), new Set(["work"]));
    expect(merged.find((row) => row.threadId === "work")).toMatchObject({ title: "Compare flights", background: true });
    expect(merged.find((row) => row.threadId === "draft")?.background).toBeUndefined();
    expect(inboxThreads(merged, "all").map((row) => row.threadId)).toEqual(["chat"]);
    expect(inboxThreads(merged, "all", "draft").map((row) => row.threadId)).toEqual(["chat", "draft"]);
    expect(inboxThreads(merged, "waiting")).toEqual([]);
  });

  it("prefers a locally known title over the server's", () => {
    const merged = mergeThreadRows(listed, [], new Map([["chat", "Renamed"]]), undefined);
    expect(merged[0]?.title).toBe("Renamed");
  });
});


describe("isWaiting", () => {
  const now = Date.parse("2030-01-01T12:00:00Z");
  it("is false for a thread that is not awaiting, even with a stale snooze", () => {
    expect(isWaiting({ awaitingAction: false, snoozedUntil: "2031-01-01T00:00:00Z" }, now)).toBe(false);
  });
  it("is false while snoozed and true once the snooze has passed", () => {
    expect(isWaiting({ awaitingAction: true, snoozedUntil: "2030-01-01T13:00:00Z" }, now)).toBe(false);
    expect(isWaiting({ awaitingAction: true, snoozedUntil: "2030-01-01T11:00:00Z" }, now)).toBe(true);
    expect(isWaiting({ awaitingAction: true }, now)).toBe(true);
  });
});

describe("nextWaitingThread", () => {
  const now = Date.parse("2030-01-01T12:00:00Z");
  const queue = [
    { threadId: "a", awaitingAction: true },
    { threadId: "snoozed", awaitingAction: true, snoozedUntil: "2030-01-01T15:00:00Z" },
    { threadId: "b", awaitingAction: true },
    { threadId: "idle", awaitingAction: false },
    { threadId: "c", awaitingAction: true },
  ];

  it("cycles circularly across three or more waiting threads", () => {
    expect(nextWaitingThread(queue, null, now)?.threadId).toBe("a");
    expect(nextWaitingThread(queue, "idle", now)?.threadId).toBe("a");
    expect(nextWaitingThread(queue, "a", now)?.threadId).toBe("b");
    expect(nextWaitingThread(queue, "b", now)?.threadId).toBe("c");
    expect(nextWaitingThread(queue, "c", now)?.threadId).toBe("a");
  });

  it("returns undefined when no other thread is waiting", () => {
    expect(nextWaitingThread([{ threadId: "only", awaitingAction: true }], "only", now)).toBeUndefined();
    expect(nextWaitingThread([{ threadId: "idle", awaitingAction: false }], null, now)).toBeUndefined();
  });
});

describe("todo rows", () => {
  it("lists a waiting Todo under Waiting by its own row id", () => {
    const row = todoRow({ todoId: "t1", title: "Book club", waiting: true, unread: false, at: base.createdAt });
    expect(todoIdOfRow(row.threadId)).toBe("t1");
    expect(todoIdOfRow("chat")).toBeUndefined();
    expect(inboxThreads([...rows, row], "waiting").map((r) => r.threadId)).toContain(row.threadId);
  });

  it("keeps Todo rows out of Unfiled", () => {
    const row = todoRow({ todoId: "t1", title: "Book club", waiting: false, unread: true, at: base.createdAt });
    expect(inboxThreads([...rows, row], "all").map((r) => r.threadId)).toContain(row.threadId);
    expect(inboxThreads([...rows, row], "unfiled").map((r) => r.threadId)).not.toContain(row.threadId);
    expect(isUnfiled(row)).toBe(false);
    expect(isUnfiled({ threadId: "chat" })).toBe(true);
  });
});

describe("folder section state & empty messages", () => {
  it("starts collapsed when no custom folders exist and expanded once folders exist, while honoring explicit toggles", () => {
    expect(resolveFoldersExpanded(null, 0, "waiting")).toBe(false);
    expect(resolveFoldersExpanded(null, 0, "all")).toBe(false);
    expect(resolveFoldersExpanded(null, 2, "waiting")).toBe(true);
    expect(resolveFoldersExpanded(true, 0, "waiting")).toBe(true);
    expect(resolveFoldersExpanded(false, 2, "waiting")).toBe(false);
  });

  it("stays expanded when a folder-scoped filter is active even if custom folder count drops to zero", () => {
    expect(resolveFoldersExpanded(null, 0, "unfiled")).toBe(true);
    expect(resolveFoldersExpanded(null, 0, "folder:work")).toBe(true);
  });

  it("never resets Waiting or All when collapsing folders, and falls back to All from folder filters", () => {
    expect(filterAfterCollapsingFolders("waiting")).toBe("waiting");
    expect(filterAfterCollapsingFolders("all")).toBe("all");
    expect(filterAfterCollapsingFolders("unfiled")).toBe("all");
    expect(filterAfterCollapsingFolders("folder:work")).toBe("all");
  });

  it("provides tailored empty copy for folders, unfiled, and all", () => {
    expect(emptyInboxMessage("folder:work", "Work")).toEqual({
      title: "No conversations in Work",
      sub: "Start a new conversation here or move one into this folder.",
    });
    expect(emptyInboxMessage("folder:missing")).toEqual({
      title: "No conversations in this folder",
      sub: "Start a new conversation here or move one into this folder.",
    });
    expect(emptyInboxMessage("unfiled")).toEqual({
      title: "No unfiled conversations",
      sub: "Start a new conversation here or move one out of a folder.",
    });
    expect(emptyInboxMessage("all")).toEqual({
      title: "No conversations yet",
      sub: "Create a new conversation to get started",
    });
  });
});
