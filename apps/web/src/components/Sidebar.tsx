import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  Search,
  X,
  ChevronDown,
  Loader2,
  Pen,
  Pin,
  PinOff,
  Trash2,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderInput,
  MoreHorizontal,
  Pencil,
  Check,
  ArrowRight,
  ListTodo,
  MessageSquare,
  Network,
  Clock,
  type LucideIcon,
} from "lucide-react";
import { useAgentName } from "./agent-names.js";
import { ThreadRowMenu } from "./ThreadRowMenu.js";
import { useIsMobile } from "../use-is-mobile.js";
import type { ApiClient, FolderInfo, ThreadInfo, SearchHit } from "@/api-client";
import { useKnownThreadIds, useRunningThreadIds } from "../use-thread-slice.js";
import { datePeriod, PERIOD_ORDER, relativeTime, type DatePeriod } from "../lib/conversation.js";
import { selectionAfterDelete } from "../lib/list-nav.js";
import {
  useHotkey,
  useLayer,
  useHotkeyChord,
  useThreadIndexHotkeys,
} from "../hotkeys/index.js";
import {
  SELECTABLE_LIST_ZONE,
  useSelectableListNavigation,
} from "../use-selectable-list-navigation.js";
import {
  createSidebarRefresh,
  createThreadCompletionRefresh,
  subscribeSidebarRefresh,
} from "../sidebar-refresh.js";
import { protocolStreamStore } from "../protocol-stream-store.js";
import { createConversationSearch } from "../conversation-search.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { useAppToast } from "./AppToast.js";
import { SwipeToDelete } from "./SwipeToDelete.js";
import { FolderNameDialog } from "./FolderNameDialog.js";
import { activeSnooze } from "../lib/todo-ownership.js";
import { SnoozeMenu } from "./SnoozeMenu.js";
import {
  emptyInboxMessage,
  filterAfterCollapsingFolders,
  formatSnoozeTime,
  inboxThreads,
  isListed,
  isUnfiled,
  isWaiting,
  mergeThreadRows,
  nextWaitingThread,
  resolveFoldersExpanded,
  todoIdOfRow,
  todoRow,
  waitingReason,
  type InboxFilter,
} from "../lib/inbox-views.js";
import type { InboxTodoItem } from "../lib/todo-ownership.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

export interface SidebarProps {
  client: ApiClient;
  openedThreads: ReadonlySet<string>;
  /** The selected row: a thread id, or a Todo row's id (`todoRowId`). */
  activeThreadId: string | null;
  onSelect: (threadId: string) => void;
  onSelectTodo?: (todoId: string) => void;
  onNewChat: (folderId?: string) => void | Promise<void>;
  onOpenThread: (threadId: string) => void;
  onOpenSearchHit?: (hit: SearchHit) => void;
  onDeleted: (threadId: string) => void;
  onThreadsLoaded?: (rows: ThreadInfo[]) => void;
  /** The server reported a metadata change (threads, folders, or Todos), not a routine reload. */
  onMetadataChanged?: () => void;
  threadTitles?: ReadonlyMap<string, string>;
  /** The open Todo each thread was flagged into, shown as a chip on its row. */
  threadTodos?: ReadonlyMap<string, { title: string }>;
  /** Todos the Inbox lists by their own row; their work threads are never listed. */
  todoItems?: readonly InboxTodoItem[];
  /** Threads known to be waiting on the user, available before the sidebar finishes its first fetch. */
  awaitingThreadIds?: ReadonlySet<string>;
  /** Work threads known locally, including ones the server no longer lists. */
  backgroundThreadIds?: ReadonlySet<string>;
  /** Incremented on explicit thread opens (0 on initial auto-open or plain Inbox tab switches). */
  revealToken?: number;
  listRef?: React.RefObject<HTMLDivElement | null>;
  onFocusComposer?: () => void;
  initialFilter?: InboxFilter;
}

type Filter = InboxFilter;

type FolderEditor =
  | { mode: "create" }
  | { mode: "rename"; folder: FolderInfo };

export function Sidebar({
  client,
  openedThreads,
  activeThreadId,
  onSelect,
  onSelectTodo,
  onNewChat,
  onOpenThread,
  onOpenSearchHit,
  onDeleted,
  onThreadsLoaded,
  onMetadataChanged,
  threadTitles,
  threadTodos,
  todoItems,
  awaitingThreadIds,
  backgroundThreadIds,
  revealToken = 0,
  listRef,
  onFocusComposer,
  initialFilter = "waiting",
}: SidebarProps) {
  const notify = useAppToast();
  const localKnown = useKnownThreadIds();
  const localRunning = useRunningThreadIds();
  const agentName = useAgentName();
  const [threads, setThreads] = useState<ThreadInfo[]>([]);
  const [folders, setFolders] = useState<FolderInfo[]>([]);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [filter, setFilter] = useState<Filter>(initialFilter);
  const [foldersExpanded, setFoldersExpanded] = useState<boolean | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set<string>(["Last Week", "This Month", "Older"]),
  );
  const [confirmDelete, setConfirmDelete] = useState<ThreadInfo | null>(null);
  const [folderEditor, setFolderEditor] = useState<FolderEditor | null>(null);
  const [confirmFolderDelete, setConfirmFolderDelete] = useState<FolderInfo | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [swipedThreadId, setSwipedThreadId] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const threadListRef = useRef<HTMLDivElement | null>(null);
  const sidebarScrollRef = useRef<HTMLDivElement | null>(null);
  const deleteDialogWasOpen = useRef(false);
  const messageSearchRef = useRef<ReturnType<typeof createConversationSearch> | null>(null);
  const setThreadListElement = useCallback(
    (element: HTMLDivElement | null) => {
      threadListRef.current = element;
      if (listRef) listRef.current = element;
    },
    [listRef],
  );

  const refreshThreads = useMemo(
    () =>
      createSidebarRefresh(client, {
        onThreads: (list) => {
          setThreads(list);
          onThreadsLoaded?.(list);
        },
      }),
    [client, onThreadsLoaded],
  );

  const refresh = useCallback(async () => {
    const [threadList, folderList] = await Promise.all([
      refreshThreads(),
      client.listFolders(),
    ]);
    setFolders(folderList);
    return threadList;
  }, [client, refreshThreads]);

  const completionRefresh = useMemo(
    () =>
      createThreadCompletionRefresh(refresh, (message, error) =>
        console.error(message, error),
      ),
    [refresh],
  );

  const onMetadataChangedRef = useRef(onMetadataChanged);
  onMetadataChangedRef.current = onMetadataChanged;
  useEffect(() => {
    return subscribeSidebarRefresh(
      client,
      () => {
        onMetadataChangedRef.current?.();
        return refresh();
      },
      (message, error) => console.error(message, error),
    );
  }, [client, refresh]);

  useEffect(() => () => completionRefresh.dispose(), [completionRefresh]);

  useEffect(() => {
    return protocolStreamStore.subscribeRunCompletions((threadId) => {
      completionRefresh.schedule([threadId]);
    });
  }, [completionRefresh]);

  useEffect(() => {
    if (!activeThreadId) return;
    const active = threads.find((t) => t.threadId === activeThreadId);
    if (!active?.unread) return;
    // A metadata refresh may mark a visible thread unread when its run finishes. Clear it
    // locally first to avoid a badge flash while the server catches up.
    setThreads((prev) =>
      prev.map((t) => (t.threadId === activeThreadId ? { ...t, unread: false } : t)),
    );
    client.markThreadRead(activeThreadId).catch((err) => console.error("mark read failed", err));
  }, [activeThreadId, threads, client]);

  const onPinToggle = useCallback(
    async (t: ThreadInfo) => {
      try {
        await client.setThreadPinned(t.threadId, !t.pinned);
        await refresh();
      } catch (err) {
        console.error("pin toggle failed", err);
        notify({
          title: t.pinned ? "Could not unpin conversation" : "Could not pin conversation",
          description: err instanceof Error ? err.message : undefined,
          tone: "error",
        });
      }
    },
    [client, notify, refresh],
  );

  const onMoveThread = useCallback(
    async (thread: ThreadInfo, folderId: string | null) => {
      try {
        const updated = await client.setThreadFolder(thread.threadId, folderId);
        setThreads((current) =>
          current.map((candidate) =>
            candidate.threadId === updated.threadId ? updated : candidate,
          ),
        );
      } catch (error) {
        console.error("move thread failed", error);
        notify({
          title: "Could not move conversation",
          description: error instanceof Error ? error.message : undefined,
          tone: "error",
        });
      }
    },
    [client, notify],
  );

  const saveFolder = useCallback(
    async (name: string) => {
      const editor = folderEditor;
      if (!editor) return;
      setFolderBusy(true);
      setFolderError(null);
      try {
        const folder =
          editor.mode === "create"
            ? await client.createFolder(name)
            : await client.renameFolder(editor.folder.folderId, name);
        setFolderEditor(null);
        await refresh();
        if (editor.mode === "create") {
          setFoldersExpanded(true);
          setFilter(`folder:${folder.folderId}`);
        }
      } catch (error) {
        setFolderError(error instanceof Error ? error.message : "Folder update failed");
      } finally {
        setFolderBusy(false);
      }
    },
    [client, folderEditor, refresh],
  );

  const deleteFolder = useCallback(async () => {
    const folder = confirmFolderDelete;
    if (!folder) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      await client.deleteFolder(folder.folderId);
      setConfirmFolderDelete(null);
      if (filter === `folder:${folder.folderId}`) {
        setFoldersExpanded(true);
        setFilter("unfiled");
      }
      await refresh();
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : "Folder deletion failed");
    } finally {
      setFolderBusy(false);
    }
  }, [client, confirmFolderDelete, filter, refresh]);

  // The dialog layer keeps Enter and Escape from reaching list/global bindings.
  useLayer("sidebar-delete", {
    active: !!confirmDelete || !!folderEditor || !!confirmFolderDelete,
    onEscape: () => {
      setConfirmDelete(null);
      setFolderEditor(null);
      setConfirmFolderDelete(null);
      setFolderError(null);
    },
  });

  useEffect(() => {
    if (confirmDelete) {
      deleteDialogWasOpen.current = true;
      return;
    }
    if (!deleteDialogWasOpen.current) return;
    deleteDialogWasOpen.current = false;
    threadListRef.current?.focus();
  }, [confirmDelete]);

  useEffect(() => {
    const messageSearch = createConversationSearch(client, {
      onHits: setHits,
      onSearching: setSearching,
      onError: (error) => {
        console.error("conversation search failed", error);
        notify({
          title: "Search unavailable",
          description: error instanceof Error ? error.message : undefined,
          tone: "error",
        });
      },
    });
    messageSearchRef.current = messageSearch;
    return () => {
      if (messageSearchRef.current === messageSearch) messageSearchRef.current = null;
      messageSearch.dispose();
    };
  }, [client, notify]);

  const onQueryChange = useCallback(
    (q: string) => {
      setQuery(q);
      messageSearchRef.current?.query(q);
    },
    [],
  );

  const rows = useMemo(() => {
    const synthetic = new Set(openedThreads);
    for (const id of localKnown) synthetic.add(id);
    // A fresh chat can render before its store attachment effect runs.
    if (activeThreadId && !todoIdOfRow(activeThreadId)) synthetic.add(activeThreadId);
    const conversations = mergeThreadRows(threads, synthetic, threadTitles, backgroundThreadIds).filter((t) => !t.background);
    return [...conversations, ...(todoItems ?? []).map(todoRow)];
  }, [threads, openedThreads, localKnown, activeThreadId, threadTitles, backgroundThreadIds, todoItems]);

  const isUnread = useCallback(
    (t: ThreadInfo) => t.unread && t.threadId !== activeThreadId,
    [activeThreadId],
  );

  // A snooze ending returns its thread to the queue without any server event.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const next = rows
      .map((t) => (activeSnooze(t.snoozedUntil, Date.now()) ? Date.parse(t.snoozedUntil!) : Infinity))
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now() + 250, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [rows, now]);
  const onSnooze = useCallback(
    async (t: ThreadInfo, until: string | null) => {
      try {
        await client.snoozeThread(t.threadId, until);
        await refresh();
      } catch (err) {
        console.error("snooze failed", err);
        notify({
          title: "Could not snooze",
          description: err instanceof Error ? err.message : undefined,
          tone: "error",
        });
      }
    },
    [client, notify, refresh],
  );

  const visibleRows = inboxThreads(rows, filter, activeThreadId, now);

  // Opening a thread the Waiting queue does not list (a todo's conversation, a new chat) would leave it
  // unselected in the list, so switch to All. Auto-open on load and plain Inbox navigation keep revealToken 0.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const awaitingThreadIdsRef = useRef(awaitingThreadIds);
  awaitingThreadIdsRef.current = awaitingThreadIds;
  useEffect(() => {
    if (!activeThreadId || revealToken === 0) return;
    const row = rowsRef.current.find((t) => t.threadId === activeThreadId);
    if (!row?.awaitingAction && !awaitingThreadIdsRef.current?.has(activeThreadId) && !row?.background) {
      setFilter((current) => (current === "waiting" ? "all" : current));
    }
  }, [activeThreadId, revealToken]);
  const listedRows = useMemo(
    () => rows.filter((t) => isListed(t, activeThreadId)),
    [rows, activeThreadId],
  );
  const actionCount = useMemo(
    () => rows.filter((t) => isWaiting(t, now)).length,
    [rows, now],
  );
  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const thread of listedRows) {
      if (thread.folderId) {
        counts.set(thread.folderId, (counts.get(thread.folderId) ?? 0) + 1);
      }
    }
    return counts;
  }, [listedRows]);
  const unfiledCount = useMemo(
    () => listedRows.filter(isUnfiled).length,
    [listedRows],
  );
  const foldersOpen = resolveFoldersExpanded(foldersExpanded, folders.length, filter);
  const toggleFolders = useCallback(() => {
    if (foldersOpen) {
      setFilter((current) => filterAfterCollapsingFolders(current));
    }
    setFoldersExpanded(!foldersOpen);
  }, [foldersOpen]);
  const activeFolder = useMemo(
    () =>
      filter.startsWith("folder:")
        ? folders.find((f) => f.folderId === filter.slice("folder:".length))
        : undefined,
    [filter, folders],
  );

  const groups = useMemo(() => {
    const pinned = visibleRows.filter((t) => t.pinned);
    const rest = visibleRows.filter((t) => !t.pinned);
    const byPeriod = new Map<string, ThreadInfo[]>();
    for (const t of rest) {
      const period: DatePeriod = t.lastActivityAt
        ? datePeriod(t.lastActivityAt)
        : "Today";
      const arr = byPeriod.get(period) ?? [];
      arr.push(t);
      byPeriod.set(period, arr);
    }
    const recency = (t: ThreadInfo) =>
      t.lastActivityAt ? Date.parse(t.lastActivityAt) : Infinity;
    const byRecency = (a: ThreadInfo, b: ThreadInfo) => recency(b) - recency(a);
    const out: { period: string; rows: ThreadInfo[] }[] = [];
    if (pinned.length > 0) out.push({ period: "Pinned", rows: pinned });
    for (const period of PERIOD_ORDER) {
      const arr = byPeriod.get(period);
      if (arr && arr.length > 0) out.push({ period, rows: [...arr].sort(byRecency) });
    }
    return out;
  }, [visibleRows]);

  const toggle = (period: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(period)) next.delete(period);
      else next.add(period);
      return next;
    });

  const searchActive = query.trim().length > 0;

  const todoNeeds = useMemo(
    () => new Map((todoItems ?? []).map((item) => [item.todoId, item.need])),
    [todoItems],
  );

  const openOrSelect = useCallback(
    (t: ThreadInfo) => {
      setSwipedThreadId(null);
      const todoId = todoIdOfRow(t.threadId);
      if (todoId) onSelectTodo?.(todoId);
      else if (openedThreads.has(t.threadId) || t.threadId === activeThreadId) onSelect(t.threadId);
      else onOpenThread(t.threadId);
    },
    [openedThreads, activeThreadId, onSelect, onSelectTodo, onOpenThread],
  );

  const activeRow = rows.find((t) => t.threadId === activeThreadId);
  const snoozedRows = useMemo(
    () =>
      rows
        .filter((t) => t.awaitingAction && activeSnooze(t.snoozedUntil, now))
        .sort((a, b) => Date.parse(a.snoozedUntil!) - Date.parse(b.snoozedUntil!)),
    [rows, now],
  );
  const otherWaiting = useMemo(
    () => rows.filter((t) => isWaiting(t, now) && t.threadId !== activeThreadId),
    [rows, activeThreadId, now],
  );
  const nextWaitingFocusTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(nextWaitingFocusTimerRef.current), []);
  const openNextWaiting = useCallback(() => {
    const target = nextWaitingThread(rows, activeThreadId, now);
    if (!target) return;
    openOrSelect(target);
    // The answer box mounts once the thread has rendered.
    clearTimeout(nextWaitingFocusTimerRef.current);
    nextWaitingFocusTimerRef.current = setTimeout(() => onFocusComposer?.(), 150);
  }, [rows, activeThreadId, now, openOrSelect, onFocusComposer]);
  useHotkey("app.nextWaiting", openNextWaiting, { enabled: otherWaiting.length > 0 });

  const visibleOrder = useMemo<ThreadInfo[]>(() => {
    const out: ThreadInfo[] = [];
    for (const g of groups) if (!collapsed.has(g.period)) out.push(...g.rows);
    return out;
  }, [groups, collapsed]);

  const listNavigation = useSelectableListNavigation({
    itemIds: visibleOrder.map((thread) => thread.threadId),
    selectedId: activeThreadId,
    onSelect: (threadId) => {
      const target = visibleOrder.find((thread) => thread.threadId === threadId);
      if (target) openOrSelect(target);
    },
    ...(onFocusComposer ? { onActivate: () => onFocusComposer() } : {}),
    scrollElementRef: sidebarScrollRef,
  });
  const { scrollToItem, setListElement } = listNavigation;
  const setNavigableListElement = useCallback(
    (element: HTMLDivElement | null) => {
      setThreadListElement(element);
      setListElement(element);
    },
    [setListElement, setThreadListElement],
  );
  useThreadIndexHotkeys(
    useCallback(
      (index: number) => {
        const target = visibleOrder[index];
        if (!target) return;
        openOrSelect(target);
        scrollToItem(target.threadId);
      },
      [visibleOrder, openOrSelect, scrollToItem],
    ),
  );

  const onDeleteConfirm = useCallback(async () => {
    const t = confirmDelete;
    if (!t) return;
    const deletedIndex = visibleOrder.findIndex((row) => row.threadId === t.threadId);
    // On mobile the list is what's on screen, so opening the neighbor would yank the user into a chat.
    const replacement =
      t.threadId === activeThreadId && !isMobile
        ? selectionAfterDelete(visibleOrder, deletedIndex)
        : undefined;
    setConfirmDelete(null);
    try {
      await client.deleteThread(t.threadId);
      onDeleted(t.threadId);
      if (replacement) openOrSelect(replacement);
      await refresh();
      notify({ title: "Conversation deleted", tone: "success" });
    } catch (err) {
      console.error("delete failed", err);
      notify({
        title: "Could not delete conversation",
        description: err instanceof Error ? err.message : undefined,
        tone: "error",
      });
    }
  }, [
    confirmDelete,
    visibleOrder,
    activeThreadId,
    isMobile,
    client,
    onDeleted,
    openOrSelect,
    notify,
    refresh,
  ]);
  const requestDeleteActive = useCallback(() => {
    if (!activeThreadId || todoIdOfRow(activeThreadId)) return;
    const t = rows.find((r) => r.threadId === activeThreadId);
    if (t) setConfirmDelete(t);
  }, [activeThreadId, rows]);
  useHotkey("list.deleteConversation", requestDeleteActive);
  useHotkeyChord("Backspace", `zone:${SELECTABLE_LIST_ZONE}`, requestDeleteActive);

  return (
    <div className="sidebar">
      <div className="sidebar-header">
        <div className="sidebar-search-wrap">
          <Search size={15} className="sidebar-search-icon" />
          <input
            ref={listNavigation.searchInputRef}
            className="sidebar-search"
            placeholder="Search…"
            aria-label="Search conversations"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
          {searching ? (
            <Loader2 size={15} className="sidebar-search-spin spin" />
          ) : query ? (
            <button
              type="button"
              className="sidebar-search-clear"
              aria-label="Clear search"
              onClick={() => onQueryChange("")}
            >
              <X size={15} />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="new-chat"
          onClick={() =>
            void onNewChat(filter.startsWith("folder:") ? filter.slice("folder:".length) : undefined)
          }
        >
          <Plus size={15} />
          <span>New</span>
        </button>
      </div>

      <div className="sidebar-filter">
        <div className="segmented">
          <button
            type="button"
            className={`segmented-btn${filter === "waiting" ? " active" : ""}`}
            title="Conversations, workflow decisions and todo questions waiting on you"
            onClick={() => setFilter("waiting")}
          >
            Waiting
            {actionCount > 0 && <span className="segmented-count">{actionCount}</span>}
          </button>
          <button
            type="button"
            className={`segmented-btn${filter === "all" ? " active" : ""}`}
            title="Every conversation, including ones that are not waiting on you; unread ones are bold"
            onClick={() => setFilter("all")}
          >
            All
          </button>
        </div>
      </div>

      <div className={`sidebar-folders${foldersOpen ? "" : " collapsed"}`}>
        <div className="sidebar-folders-head">
          <button
            type="button"
            className="sidebar-folders-toggle"
            aria-expanded={foldersOpen}
            aria-controls="sidebar-folder-list"
            onClick={toggleFolders}
          >
            <ChevronDown
              size={12}
              className={`sidebar-folders-chevron${foldersOpen ? "" : " collapsed"}`}
              aria-hidden="true"
            />
            <span>Folders</span>
            {folders.length > 0 && (
              <span className="sidebar-folders-count">({folders.length})</span>
            )}
          </button>
          <button
            type="button"
            className="sidebar-folder-add"
            aria-label="Create folder"
            title="Create folder"
            onClick={() => {
              setFolderError(null);
              setFolderEditor({ mode: "create" });
            }}
          >
            <FolderPlus size={15} />
          </button>
        </div>
        {foldersOpen && (
          <div className="sidebar-folder-list" id="sidebar-folder-list">
            <button
              type="button"
              className={`sidebar-folder-row${filter === "unfiled" ? " active" : ""}`}
              aria-current={filter === "unfiled" ? "true" : undefined}
              onClick={() => setFilter("unfiled")}
            >
              <FolderOpen size={15} aria-hidden="true" />
              <span className="sidebar-folder-name">Unfiled</span>
              <span className="sidebar-folder-count">{unfiledCount}</span>
            </button>
            {folders.map((folder) => {
              const isActive = filter === `folder:${folder.folderId}`;
              return (
                <div
                  className={`sidebar-folder-row${isActive ? " active" : ""}`}
                  key={folder.folderId}
                >
                  <button
                    type="button"
                    className="sidebar-folder-select"
                    aria-current={isActive ? "true" : undefined}
                    onClick={() => setFilter(`folder:${folder.folderId}`)}
                  >
                    <Folder size={15} aria-hidden="true" />
                    <span className="sidebar-folder-name">{folder.name}</span>
                  </button>
                  <span className="sidebar-folder-count">
                    {folderCounts.get(folder.folderId) ?? 0}
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className="sidebar-folder-actions"
                        aria-label={`Manage ${folder.name}`}
                        title="Folder actions"
                      >
                        <MoreHorizontal size={15} />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="thread-folder-menu">
                      <DropdownMenuItem
                        onSelect={() => {
                          setFolderError(null);
                          setFolderEditor({ mode: "rename", folder });
                        }}
                      >
                        <Pencil /> Rename
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => {
                          setFolderError(null);
                          setConfirmFolderDelete(folder);
                        }}
                      >
                        <Trash2 /> Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {otherWaiting.length > 0 && !(activeRow && isWaiting(activeRow, now)) && (
        <button type="button" className="sidebar-next-waiting" onClick={openNextWaiting}>
          Next waiting ({otherWaiting.length})
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      )}

      <div
        className="sidebar-scroll"
        ref={sidebarScrollRef}
        onScroll={swipedThreadId ? () => setSwipedThreadId(null) : undefined}
      >
        {searchActive ? (
          hits.length === 0 ? (
            <div className="sidebar-empty">
              <div className="sidebar-empty-title">No results</div>
              <div className="sidebar-empty-sub">No conversations match “{query}”</div>
            </div>
          ) : (
            <ul className="search-hits" data-testid="search-hits">
              {hits.map((h, i) => (
                <li key={`${h.threadId}:${h.messageId}:${i}`}>
                  <button
                    type="button"
                    className="hit"
                    onClick={() =>
                      onOpenSearchHit ? onOpenSearchHit(h) : onOpenThread(h.threadId)
                    }
                  >
                    <span className="hit-role">{h.role}</span>
                    <span className="hit-snippet">
                      {h.highlights.map((part, partIndex) =>
                        part.highlighted ? (
                          <mark key={partIndex}>{part.text}</mark>
                        ) : (
                          <span key={partIndex}>{part.text}</span>
                        ),
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : visibleRows.length === 0 ? (
          filter === "waiting" ? (
            <div className="sidebar-empty">
              <div className="sidebar-empty-title">Nothing is waiting on you</div>
              <div className="sidebar-empty-sub">
                {snoozedRows.length > 0
                  ? `${snoozedRows.length} snoozed — the next returns ${formatSnoozeTime(snoozedRows[0]!.snoozedUntil!)}.`
                  : "Questions from agents and workflow decisions show up here. See All for every conversation."}
              </div>
            </div>
          ) : (
            (() => {
              const empty = emptyInboxMessage(filter, activeFolder?.name);
              return (
                <div className="sidebar-empty">
                  <div className="sidebar-empty-title">{empty.title}</div>
                  <div className="sidebar-empty-sub">{empty.sub}</div>
                </div>
              );
            })()
          )
        ) : (
          <div
            className="thread-groups"
            data-testid="thread-list"
            data-hotkey-zone={SELECTABLE_LIST_ZONE}
            ref={setNavigableListElement}
            tabIndex={0}
            role="listbox"
            aria-label="Conversations"
            aria-activedescendant={listNavigation.activeDescendant}
          >
            {groups.map(({ period, rows: groupRows }) => {
              const isCollapsed = collapsed.has(period);
              return (
                <div className="thread-group" key={period}>
                  <button
                    type="button"
                    className="thread-group-head"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggle(period)}
                  >
                    <ChevronDown
                      size={12}
                      className={`thread-group-chevron${isCollapsed ? " collapsed" : ""}`}
                    />
                    <span className="thread-group-title">{period}</span>
                    <span className="thread-group-count">({groupRows.length})</span>
                  </button>
                  {!isCollapsed && (
                    <ul className="thread-list">
                      {groupRows.map((t) => {
                        const running = localRunning.includes(t.threadId);
                        const unread = isUnread(t);
                        const snoozedUntil = t.awaitingAction ? activeSnooze(t.snoozedUntil, now) : undefined;
                        const needsAction = t.awaitingAction;
                        const reason = waitingReason(t);
                        const rowTodoId = todoIdOfRow(t.threadId);
                        if (rowTodoId) {
                          const need = todoNeeds.get(rowTodoId);
                          return (
                            <li
                              key={t.threadId}
                              id={listNavigation.rowId(t.threadId)}
                              ref={(element) => listNavigation.setRowElement(t.threadId, element)}
                              role="option"
                              aria-selected={t.threadId === activeThreadId}
                              onClick={() => listNavigation.selectItem(t.threadId)}
                            >
                              <div className={`thread-row${t.threadId === activeThreadId ? " active" : ""}${unread ? " unread" : ""}`}>
                                <span className="thread-main">
                                  <span className="thread-line1">
                                    <ListTodo size={13} aria-hidden="true" />
                                    <span className="thread-title">{t.title}</span>
                                    {unread && <span className="thread-unread-dot" aria-label="Unread" />}
                                    <span className="thread-time">{relativeTime(t.lastActivityAt)}</span>
                                  </span>
                                  {need && (
                                    <span className="thread-line2">
                                      <span className="thread-reason">{need}</span>
                                    </span>
                                  )}
                                </span>
                                {needsAction && filter !== "waiting" && (
                                  <span className="thread-action-pill" title="Waiting for your answer">
                                    Waiting
                                  </span>
                                )}
                              </div>
                            </li>
                          );
                        }
                        const todoLink = threadTodos?.get(t.threadId);
                        const line2Reason = reason;
                        return (
                          <li
                            key={t.threadId}
                            id={listNavigation.rowId(t.threadId)}
                            ref={(element) => listNavigation.setRowElement(t.threadId, element)}
                            role="option"
                            aria-selected={t.threadId === activeThreadId}
                            onClick={() => listNavigation.selectItem(t.threadId)}
                          >
                            <SwipeToDelete
                              open={swipedThreadId === t.threadId}
                              label={t.title}
                              onOpenChange={(open) =>
                                setSwipedThreadId(open ? t.threadId : null)
                              }
                              onDelete={() => setConfirmDelete(t)}
                            >
                              {/* A div permits sibling pin/delete buttons without invalid button nesting. */}
                              <div
                                className={`thread-row${t.threadId === activeThreadId ? " active" : ""}${unread ? " unread" : ""}`}
                              >
                                <span className="thread-main">
                                  <span className="thread-line1">
                                    {running ? (
                                      <Pen size={13} className="thread-running-icon" />
                                    ) : (
                                      <ThreadKindIcon thread={t} />
                                    )}
                                    <span className="thread-title">{t.title}</span>
                                    {unread && !running && (
                                      <span className="thread-unread-dot" aria-label="Unread" />
                                    )}
                                    <span className="thread-time">
                                      {running ? "now" : relativeTime(t.lastActivityAt)}
                                    </span>
                                  </span>
                                  {(t.agentId || t.lastMessage || line2Reason || todoLink) && (
                                    <span className="thread-line2">
                                      {line2Reason && <span className="thread-reason">{line2Reason}</span>}
                                      {todoLink && (
                                        <span className="thread-todo-marker" title={`Todo: ${todoLink.title}`}>
                                          <ListTodo size={11} aria-hidden="true" />
                                          <span className="thread-todo-title">{todoLink.title}</span>
                                        </span>
                                      )}
                                      {t.agentId && (
                                        <span className="thread-agent">{agentName(t.agentId)}</span>
                                      )}
                                      {t.lastMessage && (
                                        <span className="thread-preview">{t.lastMessage}</span>
                                      )}
                                    </span>
                                  )}
                                </span>
                                {needsAction && !snoozedUntil && filter !== "waiting" && (
                                  <span className="thread-action-pill" title="Waiting for your answer">
                                    Waiting
                                  </span>
                                )}
                                {needsAction && snoozedUntil && (
                                  <span className="thread-action-pill snoozed" title={`Snoozed until ${new Date(snoozedUntil).toLocaleString()}`}>
                                    <Clock size={11} aria-hidden="true" /> Snoozed
                                  </span>
                                )}
                                {t.source === "fork" && <span className="thread-badge">⑂</span>}
                                {isMobile ? (
                                  <ThreadRowMenu
                                    thread={t}
                                    folders={folders}
                                    canSnooze={needsAction}
                                    onSnooze={(until) => void onSnooze(t, until)}
                                    onMove={(folderId) => void onMoveThread(t, folderId)}
                                    onPinToggle={() => void onPinToggle(t)}
                                    onDelete={() => setConfirmDelete(t)}
                                    onMenuOpenChange={(menuOpen) => {
                                      if (menuOpen) setSwipedThreadId(null);
                                    }}
                                  />
                                ) : (
                                  <span className="thread-actions">
                                    {needsAction && <SnoozeMenu onSnooze={(until) => void onSnooze(t, until)} />}
                                    <DropdownMenu>
                                      <DropdownMenuTrigger asChild>
                                        <button
                                          type="button"
                                          className="thread-action"
                                          aria-label="Move conversation"
                                          title="Move to folder"
                                          onClick={(event) => event.stopPropagation()}
                                        >
                                          <FolderInput size={14} />
                                        </button>
                                      </DropdownMenuTrigger>
                                      <DropdownMenuContent
                                        align="end"
                                        className="thread-folder-menu"
                                        onClick={(event) => event.stopPropagation()}
                                      >
                                        <DropdownMenuLabel>Move to</DropdownMenuLabel>
                                        <DropdownMenuItem
                                          onSelect={() => void onMoveThread(t, null)}
                                        >
                                          {!t.folderId ? <Check /> : <FolderOpen />}
                                          Unfiled
                                        </DropdownMenuItem>
                                        {folders.length > 0 && <DropdownMenuSeparator />}
                                        {folders.map((folder) => (
                                          <DropdownMenuItem
                                            key={folder.folderId}
                                            onSelect={() =>
                                              void onMoveThread(t, folder.folderId)
                                            }
                                          >
                                            {t.folderId === folder.folderId ? (
                                              <Check />
                                            ) : (
                                              <Folder />
                                            )}
                                            {folder.name}
                                          </DropdownMenuItem>
                                        ))}
                                      </DropdownMenuContent>
                                    </DropdownMenu>
                                    <button
                                      type="button"
                                      className={`thread-action${t.pinned ? " pinned" : ""}`}
                                      aria-label={t.pinned ? "Unpin conversation" : "Pin conversation"}
                                      title={t.pinned ? "Unpin" : "Pin"}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void onPinToggle(t);
                                      }}
                                    >
                                      {t.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                                    </button>
                                    <button
                                      type="button"
                                      className="thread-action danger"
                                      aria-label="Delete conversation"
                                      title="Delete"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setConfirmDelete(t);
                                      }}
                                    >
                                      <Trash2 size={14} />
                                    </button>
                                  </span>
                                )}
                              </div>
                            </SwipeToDelete>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {!searchActive && filter === "waiting" && snoozedRows.length > 0 && (
          <details className="snoozed-section">
            <summary>Snoozed ({snoozedRows.length})</summary>
            <ul>
              {snoozedRows.map((t) => (
                <li key={t.threadId}>
                  <button type="button" className="snoozed-open" onClick={() => openOrSelect(t)}>
                    <span className="snoozed-title">{t.title}</span>
                    <span className="snoozed-when">Returns {formatSnoozeTime(t.snoozedUntil!)}</span>
                  </button>
                  <button type="button" className="snoozed-wake" onClick={() => void onSnooze(t, null)}>
                    Wake now
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      {confirmDelete && (
        <ConfirmationDialog
          title="Delete conversation?"
          message={`“${confirmDelete.title}” will be permanently deleted. This can’t be undone.`}
          confirmLabel="Delete"
          destructive
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void onDeleteConfirm()}
        />
      )}
      {folderEditor && (
        <FolderNameDialog
          title={folderEditor.mode === "create" ? "Create folder" : "Rename folder"}
          confirmLabel={folderEditor.mode === "create" ? "Create" : "Rename"}
          {...(folderEditor.mode === "rename"
            ? { initialName: folderEditor.folder.name }
            : {})}
          busy={folderBusy}
          error={folderError}
          onCancel={() => {
            setFolderEditor(null);
            setFolderError(null);
          }}
          onConfirm={(name) => void saveFolder(name)}
        />
      )}
      {confirmFolderDelete && (
        <ConfirmationDialog
          title="Delete folder?"
          message={`Conversations in “${confirmFolderDelete.name}” will move to Unfiled. No conversations will be deleted.`}
          confirmLabel="Delete"
          destructive
          busy={folderBusy}
          error={folderError}
          onCancel={() => {
            setConfirmFolderDelete(null);
            setFolderError(null);
          }}
          onConfirm={() => void deleteFolder()}
        />
      )}
    </div>
  );
}

function kindOf(thread: Pick<ThreadInfo, "background" | "graphId">): { Icon: LucideIcon; label: string } {
  if (thread.background) return { Icon: ListTodo, label: "An agent's work on a todo" };
  if (thread.graphId) return { Icon: Network, label: "Workflow run" };
  return { Icon: MessageSquare, label: "Conversation" };
}

function ThreadKindIcon({ thread }: { thread: Pick<ThreadInfo, "background" | "graphId"> }) {
  const { Icon, label } = kindOf(thread);
  return <Icon size={13} className="thread-kind-icon" role="img" aria-label={label} />;
}
