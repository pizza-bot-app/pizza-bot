/** Inbox views: Waiting is the queue of what needs the user; a Todo is listed by its own row, never by its work threads. */
import { DEFAULT_TITLE } from "@pizza-bot/core";
import type { ThreadInfo } from "@/api-client";
import { activeSnooze, type InboxTodoItem } from "./todo-ownership.js";

const TODO_ROW_PREFIX = "todo:";

/** The list id of a Todo's Inbox row; thread ids never take this form. */
export function todoRowId(todoId: string): string {
  return `${TODO_ROW_PREFIX}${todoId}`;
}

export function todoIdOfRow(rowId: string | null | undefined): string | undefined {
  return rowId?.startsWith(TODO_ROW_PREFIX) ? rowId.slice(TODO_ROW_PREFIX.length) : undefined;
}

/** A Todo's Inbox row in the list's thread-row shape, so filters, grouping and keyboard navigation treat both alike. */
export function todoRow(item: InboxTodoItem): ThreadInfo {
  return {
    threadId: todoRowId(item.todoId),
    title: item.title,
    source: "trigger",
    pinned: false,
    unread: item.unread,
    awaitingAction: item.waiting,
    createdAt: item.at,
    lastActivityAt: item.at,
    todoId: item.todoId,
  };
}

export type InboxFilter = "all" | "waiting" | "unfiled" | `folder:${string}`;

/** Auto-expand once custom folders exist or a folder-scoped filter is active; stay compact otherwise until toggled. */
export function resolveFoldersExpanded(
  userExpanded: boolean | null,
  folderCount: number,
  filter: InboxFilter = "waiting",
): boolean {
  return userExpanded ?? (folderCount > 0 || filter === "unfiled" || filter.startsWith("folder:"));
}

/** Collapsing folders clears only folder-scoped filters; Waiting and All stay put. */
export function filterAfterCollapsingFolders(filter: InboxFilter): InboxFilter {
  return filter === "unfiled" || filter.startsWith("folder:") ? "all" : filter;
}

export function emptyInboxMessage(
  filter: InboxFilter,
  folderName?: string,
): { title: string; sub: string } {
  if (filter === "unfiled") {
    return {
      title: "No unfiled conversations",
      sub: "Start a new conversation here or move one out of a folder.",
    };
  }
  if (filter.startsWith("folder:")) {
    return {
      title: folderName ? `No conversations in ${folderName}` : "No conversations in this folder",
      sub: "Start a new conversation here or move one into this folder.",
    };
  }
  return {
    title: "No conversations yet",
    sub: "Create a new conversation to get started",
  };
}

type FilterableThread = Pick<
  ThreadInfo,
  | "threadId"
  | "awaitingAction"
  | "snoozedUntil"
  | "folderId"
  | "background"
  | "createdAt"
  | "title"
  | "lastMessage"
  | "unread"
>;

/** A conversation the user opened with New and has not sent in: it exists only in this window. */
export function isBlankDraft(thread: Pick<ThreadInfo, "createdAt" | "title" | "lastMessage">): boolean {
  return thread.createdAt === "" && thread.title === DEFAULT_TITLE && !thread.lastMessage;
}

/** Whether a row belongs in the Inbox lists; a work thread never does, since its Todo's row stands for it. */
export function isListed(thread: FilterableThread, activeThreadId?: string | null): boolean {
  if (thread.background) return false;
  if (isBlankDraft(thread)) return thread.threadId === activeThreadId;
  return true;
}

/** A conversation outside every folder; Todo rows belong to no folder view. */
export function isUnfiled(thread: Pick<ThreadInfo, "threadId" | "folderId">): boolean {
  return !thread.folderId && todoIdOfRow(thread.threadId) === undefined;
}

/** Waiting on the user and not deferred: what the Waiting queue, its count and the interrupt cues cover. */
export function isWaiting(thread: Pick<ThreadInfo, "awaitingAction" | "snoozedUntil">, now = Date.now()): boolean {
  return thread.awaitingAction && !activeSnooze(thread.snoozedUntil, now);
}

/** Next waiting thread after the active one (wrapping around), or undefined when no other thread is waiting. */
export function nextWaitingThread<T extends Pick<ThreadInfo, "threadId" | "awaitingAction" | "snoozedUntil">>(
  rows: readonly T[],
  activeThreadId: string | null | undefined,
  now = Date.now(),
): T | undefined {
  const waiting = rows.filter((row) => isWaiting(row, now));
  if (waiting.length === 0) return undefined;
  const activeIndex = activeThreadId ? waiting.findIndex((row) => row.threadId === activeThreadId) : -1;
  if (activeIndex === -1) return waiting[0];
  if (waiting.length === 1) return undefined;
  return waiting[(activeIndex + 1) % waiting.length];
}

/** When a snoozed thread returns, e.g. "Tue 9:00 AM". */
export function formatSnoozeTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}

/** Why a thread is in the Waiting queue, or undefined when nothing is owed. */
export function waitingReason(thread: Pick<ThreadInfo, "awaitingAction" | "background" | "graphId">): string | undefined {
  if (!thread.awaitingAction) return undefined;
  if (thread.background) return "Asked you a question";
  if (thread.graphId) return "Needs your decision";
  return "Waiting for your answer";
}

export function inboxThreads<T extends FilterableThread>(
  rows: readonly T[],
  filter: InboxFilter,
  activeThreadId?: string | null,
  now = Date.now(),
): T[] {
  const listed = rows.filter((thread) => isListed(thread, activeThreadId));
  if (filter === "waiting") return listed.filter((thread) => isWaiting(thread, now));
  if (filter === "unfiled") return listed.filter(isUnfiled);
  if (filter.startsWith("folder:")) {
    const folderId = filter.slice("folder:".length);
    return listed.filter((thread) => thread.folderId === folderId);
  }
  return listed;
}

/**
 * Server rows plus a placeholder for each open or locally known thread the server
 * does not list. A work thread drops out of the server list once answered, so its
 * placeholder keeps the `background` flag and stays out of the Inbox views.
 */
export function mergeThreadRows(
  listed: readonly ThreadInfo[],
  local: Iterable<string>,
  titles: ReadonlyMap<string, string> | undefined,
  backgroundIds: ReadonlySet<string> | undefined,
): ThreadInfo[] {
  const known = new Map<string, ThreadInfo>();
  for (const t of listed) {
    const title = titles?.get(t.threadId);
    known.set(t.threadId, title && title !== t.title ? { ...t, title } : t);
  }
  for (const id of local) {
    if (known.has(id)) continue;
    known.set(id, {
      threadId: id,
      title: titles?.get(id) ?? DEFAULT_TITLE,
      source: "user",
      pinned: false,
      unread: false,
      awaitingAction: false,
      createdAt: "",
      lastActivityAt: "",
      ...(backgroundIds?.has(id) ? { background: true as const } : {}),
    });
  }
  return [...known.values()];
}

