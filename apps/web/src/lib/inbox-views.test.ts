import { describe, expect, it } from "vitest";
import { inboxThreads, isWaiting, mergeThreadRows, nextWaitingThread, waitingReason } from "./inbox-views.js";
import type { ThreadInfo } from "@/api-client";

const base = { createdAt: "2026-01-01T00:00:00Z", title: "Thread" };
const rows = [
  { ...base, threadId: "chat", awaitingAction: false, unread: true },
  { ...base, threadId: "filed", awaitingAction: true, unread: false, folderId: "work" },
  { ...base, threadId: "work-thread", awaitingAction: true, unread: true, background: true as const, folderId: "work" },
  { ...base, threadId: "home-read", awaitingAction: false, unread: false, agentHome: true },
  { ...base, threadId: "home-unread", awaitingAction: false, unread: true, agentHome: true },
  { ...base, threadId: "home-waiting", awaitingAction: true, unread: false, agentHome: true },
  { ...base, threadId: "draft", awaitingAction: false, unread: false, createdAt: "", title: "New conversation" },
];
const isUnread = (row: (typeof rows)[number]) => row.unread;
const ids = (filter: Parameters<typeof inboxThreads>[1], active?: string) =>
  inboxThreads(rows, filter, isUnread, active).map((row) => row.threadId);

describe("inboxThreads", () => {
  it("lists everything waiting on the user, work threads included, in the Waiting view", () => {
    expect(ids("waiting")).toEqual(["filed", "work-thread", "home-waiting"]);
  });

  it("keeps work threads out of the browsable lists", () => {
    expect(ids("all")).not.toContain("work-thread");
    expect(ids("folder:work")).toEqual(["filed"]);
    expect(ids("unfiled")).not.toContain("filed");
  });

  it("lists an agent's home conversation only while it is unread, waiting, or open", () => {
    expect(ids("all")).toEqual(["chat", "filed", "home-unread", "home-waiting"]);
    expect(ids("all", "home-read")).toContain("home-read");
  });

  it("keeps a snoozed thread out of Waiting until the snooze passes", () => {
    const snoozed = [{ ...base, threadId: "s", awaitingAction: true, unread: false, snoozedUntil: "2030-01-01T00:00:00Z" }];
    expect(inboxThreads(snoozed, "waiting", () => false, null, Date.parse("2029-12-31T00:00:00Z"))).toEqual([]);
    expect(inboxThreads(snoozed, "waiting", () => false, null, Date.parse("2030-01-02T00:00:00Z"))).toHaveLength(1);
    expect(inboxThreads(snoozed, "all", () => false)).toHaveLength(1);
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
    expect(inboxThreads(merged, "all", () => false).map((row) => row.threadId)).toEqual(["chat"]);
    expect(inboxThreads(merged, "all", () => false, "draft").map((row) => row.threadId)).toEqual(["chat", "draft"]);
    expect(inboxThreads(merged, "waiting", () => false)).toEqual([]);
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
