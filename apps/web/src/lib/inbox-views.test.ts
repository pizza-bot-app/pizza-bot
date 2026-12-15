import { describe, expect, it } from "vitest";
import { inboxThreads, mergeThreadRows, waitingReason } from "./inbox-views.js";
import type { ThreadInfo } from "@/api-client";

const rows = [
  { threadId: "chat", awaitingAction: false, unread: true },
  { threadId: "filed", awaitingAction: true, unread: false, folderId: "work" },
  { threadId: "work-thread", awaitingAction: true, unread: true, background: true as const, folderId: "work" },
  { threadId: "home-read", awaitingAction: false, unread: false, agentHome: true },
  { threadId: "home-unread", awaitingAction: false, unread: true, agentHome: true },
  { threadId: "home-waiting", awaitingAction: true, unread: false, agentHome: true },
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
    expect(inboxThreads(merged, "all", () => false).map((row) => row.threadId)).toEqual(["chat", "draft"]);
    expect(inboxThreads(merged, "waiting", () => false)).toEqual([]);
  });

  it("prefers a locally known title over the server's", () => {
    const merged = mergeThreadRows(listed, [], new Map([["chat", "Renamed"]]), undefined);
    expect(merged[0]?.title).toBe("Renamed");
  });
});

