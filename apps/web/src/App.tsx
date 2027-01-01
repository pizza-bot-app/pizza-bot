import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClient, errorMessage, type SearchHit, type ThreadInfo } from "@/api-client";
import {
  Activity,
  ChevronLeft,
  Inbox,
  MessageCircle,
} from "lucide-react";
import { useAppToast } from "@/components/AppToast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatPane } from "./components/ChatPane.js";
import { FirstRunSetup } from "./components/setup/FirstRunSetup.js";
import {
  composerSetup,
  readSetupSkipped,
  rememberSetupSkipped,
  shouldOpenSetup,
} from "./components/setup/setup-state.js";
import { Sidebar } from "./components/Sidebar.js";
import { ActivityRail } from "./components/ActivityRail.js";
import { VersionMismatchBanner } from "./components/VersionMismatchBanner.js";
import { StatusBar } from "./components/StatusBar.js";
import {
  useRunningThreadIds,
  useThreadMeta,
} from "./use-thread-slice.js";
import { protocolStreamStore } from "./protocol-stream-store.js";
import { resolveApiBase, resolveApiHeaders } from "./api-config.js";
import { useAgentsAdmin, useGraphs, useSkillsAdmin, useMcpServersAdmin, useMemoriesAdmin, useModels, usePluginsAdmin, useProvidersAdmin, useStatus, useTodos, useTriggers } from "./use-app-data.js";
import { attentionCount, DEFAULT_TITLE, PIZZA_BOT_AGENT } from "@pizza-bot/core";
import { SkillsModule } from "./components/skills/SkillsModule.js";
import { AgentsModule } from "./components/agents/AgentsModule.js";
import { AgentNamesContext } from "./components/agent-names.js";
import { McpServersModule } from "./components/mcp/McpServersModule.js";
import { MemoriesModule } from "./components/memories/MemoriesModule.js";
import { TriggerModule } from "./components/schedules/TriggerModule.js";
import { GraphsModule } from "./components/graphs/GraphsModule.js";
import { GraphRunPane } from "./components/graphs/GraphRunPane.js";
import { TodosModule } from "./components/todos/TodosModule.js";
import type { WorkThreadHint } from "./components/todos/TodoDetail.js";
import { SnoozeMenu } from "./components/SnoozeMenu.js";
import { FlagThreadButton } from "./components/todos/FlagThreadButton.js";
import { flagThreadInput, flaggedThreadTodos, openTodoForThread, todoForThread } from "./lib/todo-views.js";
import { InboxTodoPane } from "./components/todos/InboxTodoPane.js";
import { ownerDisplayName } from "./components/todos/TodoDetail.js";
import { inboxTodoItems } from "./lib/todo-ownership.js";
import { todoRowId } from "./lib/inbox-views.js";
import { activeSnooze, knownWorkThreads, snoozePresets, workThreadOwned } from "./lib/todo-ownership.js";
import { formatSnoozeTime, isWaiting } from "./lib/inbox-views.js";
import { forwardOptions, recipientOptions, threadAgent, type RecipientOption } from "./lib/thread-agent.js";
import { subscribeSidebarRefresh } from "./sidebar-refresh.js";
import {
  SettingsModule,
  type SettingsCategory,
} from "./components/settings/SettingsModule.js";
import { PluginsModule } from "./components/plugins/PluginsModule.js";
import { ModuleHeader } from "./components/ModuleHeader.js";
import { MasterDetailLayout } from "./components/MasterDetailLayout.js";
import { useSettings } from "./use-settings.js";
import { L } from "./lexicon.js";
import { useChatFocus } from "./use-chat-focus.js";
import { usePromptHistory } from "./use-prompt-history.js";
import { useHotkey, HotkeyHelp } from "./hotkeys/index.js";
import { useIsMobile } from "./use-is-mobile.js";
import { useSwipeBack } from "./use-swipe-back.js";
import { availableModels, configuredModels } from "./model-options.js";
import { composerDraftStore } from "./composer-draft-store.js";
import { adminVisibility, type AppView } from "./admin-visibility.js";
import { AppNavigation } from "./components/AppNavigation.js";
import { LogsModule } from "./components/logs/LogsModule.js";
import { TabReselectContext } from "./use-tab-reselect.js";
import { useDesktopConnection } from "./use-desktop-connection.js";
import { useDesktopNotifications } from "./desktop-notifications.js";
import { useAppBadge, usePushNotifications } from "./push-notifications.js";
import { initialThreadId } from "./initial-thread-selection.js";
import { activeSelectionAfterDelete } from "./lib/list-nav.js";

function panesClass(showRail: boolean): string {
  return showRail ? "panes no-inspector" : "panes solo";
}

let paneCounter = 0;
const freshThreadId = () => `web-${Date.now().toString(36)}-${paneCounter++}`;

function NoConversation() {
  return (
    <div className="no-conversation">
      <MessageCircle size={48} strokeWidth={1} className="no-conversation-icon" />
      <h3 className="no-conversation-title">No conversation selected</h3>
      <p className="no-conversation-desc">
        Choose one from the sidebar, or use New to start a conversation.
      </p>
    </div>
  );
}

export function App() {
  const apiBase = useMemo(() => resolveApiBase(), []);
  const apiHeaders = useMemo(() => resolveApiHeaders(), []);
  const client = useMemo(
    () => new ApiClient({ baseUrl: apiBase, headers: apiHeaders }),
    [apiBase, apiHeaders],
  );

  const [view, setView] = useState<AppView>("inbox");
  const viewRef = useRef(view);
  viewRef.current = view;
  const [pluginFocus, setPluginFocus] = useState<string | undefined>(undefined);
  const openPlugin = (pluginName: string) => {
    setPluginFocus(pluginName);
    setView("plugins");
  };
  const [settingsCategory, setSettingsCategory] =
    useState<SettingsCategory>("general");
  const [routinesTab, setRoutinesTab] = useState<"cron" | "webhook">("cron");
  const visibleAdmin = adminVisibility(view);
  const desktopConnection = useDesktopConnection();
  const runningThreadIds = useRunningThreadIds();
  const runningThreadIdsRef = useRef(runningThreadIds);
  runningThreadIdsRef.current = runningThreadIds;
  /** Conversations the user opened with New and has not sent in; a second New reuses one instead of adding another. */
  const blankDraftsRef = useRef(new Set<string>());

  const agent = useMemo(
    () => ({
      id: PIZZA_BOT_AGENT.id,
      name: PIZZA_BOT_AGENT.name,
      avatar: PIZZA_BOT_AGENT.avatar,
      description: PIZZA_BOT_AGENT.description,
      suggestedPrompts: PIZZA_BOT_AGENT.suggestedPrompts.map((p) => ({ ...p })),
    }),
    [],
  );
  const skillsAdmin = useSkillsAdmin(client, visibleAdmin.skills || visibleAdmin.agents);
  // Names are needed wherever delegations or "Used by" lists render.
  const pickingAgents = view === "inbox" || view === "todos" || view === "routines";
  const agentsAdmin = useAgentsAdmin(
    client,
    visibleAdmin.agents || visibleAdmin.skills || pickingAgents,
    visibleAdmin.agents,
    pickingAgents ? 10_000 : undefined,
  );
  const agentNames = useMemo(
    () => new Map(agentsAdmin.agents.agents.map((entry) => [entry.id, entry.name])),
    [agentsAdmin.agents],
  );
  const mcpAdmin = useMcpServersAdmin(client, 5_000, visibleAdmin.mcp);
  const memoriesAdmin = useMemoriesAdmin(client, 5_000, visibleAdmin.memories);
  const pluginsAdmin = usePluginsAdmin(client, visibleAdmin.plugins);
  const {
    models,
    refresh: refreshModels,
    retry: retryModels,
  } = useModels(client);
  const {
    status: serverStatus,
    reachable: serverReachable,
    refresh: refreshStatus,
  } = useStatus(client);
  const providersAdmin = useProvidersAdmin(
    client,
    refreshModels,
    refreshStatus,
  );
  const selectableModels = useMemo(
    () =>
      availableModels(
        configuredModels(models, providersAdmin.providers),
        serverStatus?.inference.providers,
      ),
    [models, providersAdmin.providers, serverStatus?.inference.providers],
  );

  const triggers = useTriggers(client, 5_000, visibleAdmin.triggers);
  // Routines lists graphs too, so a schedule or webhook can name one.
  const graphs = useGraphs(client, 5_000, visibleAdmin.graphs || visibleAdmin.triggers);
  const todos = useTodos(client);
  const refreshTodos = todos.refresh;
  const threadTodos = useMemo(() => flaggedThreadTodos(todos.todos), [todos.todos]);
  const [todoFocus, setTodoFocus] = useState<{ id: string; token: number } | null>(null);
  const openTodo = useCallback((todoId: string) => {
    setTodoFocus((prev) => ({ id: todoId, token: (prev?.token ?? 0) + 1 }));
    setView("todos");
  }, []);
  const [newAgentSeed, setNewAgentSeed] = useState<{ tools: string[]; token: number } | null>(null);
  const createAgentForMcpServer = useCallback((serverId: string) => {
    setNewAgentSeed((prev) => ({ tools: [`mcp:${serverId}:*`], token: (prev?.token ?? 0) + 1 }));
    setView("agents");
  }, []);
  // The seed opens the editor once; returning to Agents later shows the list.
  useEffect(() => {
    if (view !== "agents") setNewAgentSeed(null);
  }, [view]);
  const [graphFocus, setGraphFocus] = useState<{ id: string; token: number } | null>(null);
  const openGraph = useCallback((graphId: string) => {
    setGraphFocus((prev) => ({ id: graphId, token: (prev?.token ?? 0) + 1 }));
    setView("graphs");
  }, []);

  const { theme, palette, persona, features, agent: agentSettings, favoriteModels } = useSettings(client);

  const [threadTitles, setThreadTitles] = useState<Map<string, string>>(() => new Map());
  const [threadActivity, setThreadActivity] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The Inbox's selected Todo row; with an active thread too, that thread is its transcript.
  const [activeTodoId, setActiveTodoId] = useState<string | null>(null);
  const activeTodoIdRef = useRef(activeTodoId);
  activeTodoIdRef.current = activeTodoId;
  const [threadModels, setThreadModels] = useState<Map<string, string>>(() => new Map());
  // A thread's graph is fixed at creation, so entries are only ever added.
  const [threadGraphIds, setThreadGraphIds] = useState<Map<string, string>>(() => new Map());
  const noteGraphThreads = useCallback((rows: Array<Pick<ThreadInfo, "threadId" | "graphId">>) => {
    setThreadGraphIds((prev) => {
      const added = rows.filter((row) => row.graphId && !prev.has(row.threadId));
      if (added.length === 0) return prev;
      const next = new Map(prev);
      for (const row of added) next.set(row.threadId, row.graphId!);
      return next;
    });
  }, []);
  const [selectedThreadModels, setSelectedThreadModels] = useState<Map<string, string>>(
    () => new Map(),
  );
  // A thread's agent is fixed at creation, so entries are only ever added.
  const [threadAgentIds, setThreadAgentIds] = useState<Map<string, string>>(() => new Map());
  const noteAgentThreads = useCallback((rows: Array<Pick<ThreadInfo, "threadId" | "agentId">>) => {
    setThreadAgentIds((prev) => {
      const added = rows.filter((row) => row.agentId && !prev.has(row.threadId));
      if (added.length === 0) return prev;
      const next = new Map(prev);
      for (const row of added) next.set(row.threadId, row.agentId!);
      return next;
    });
  }, []);
  // A new conversation's folder and recipient wait here until its first message creates it.
  const [threadDrafts, setThreadDrafts] = useState<Map<string, { folderId?: string; agentId?: string }>>(
    () => new Map(),
  );
  const threadDraftsRef = useRef(threadDrafts);
  threadDraftsRef.current = threadDrafts;

  // A Todo's work thread is listed only while it awaits the user, so both sets track each listing.
  const [backgroundThreadIds, setBackgroundThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const [awaitingThreadIds, setAwaitingThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const noteBackgroundThreads = useCallback((threadIds: readonly string[]) => {
    setBackgroundThreadIds((prev) => {
      const added = threadIds.filter((threadId) => !prev.has(threadId));
      return added.length === 0 ? prev : new Set([...prev, ...added]);
    });
  }, []);

  const mountedRef = useRef(true);
  const snoozeWakeRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Undefined until the first thread list lands, so the badge is never cleared by an empty first render.
  const [badgeThreads, setBadgeThreads] = useState<ThreadInfo[]>();
  const seedThreadMetadataRef = useRef<(rows: ThreadInfo[]) => void>(() => {});
  const seedThreadMetadata = useCallback((rows: ThreadInfo[]) => {
    setBadgeThreads(rows);
    // A waiting work thread is counted by its Todo's row instead.
    setThreadCount(rows.filter((row) => isWaiting(row) && !row.background).length);
    clearTimeout(snoozeWakeRef.current);
    const wakeAt = Math.min(
      ...rows.filter((row) => row.awaitingAction && activeSnooze(row.snoozedUntil)).map((row) => Date.parse(row.snoozedUntil!)),
    );
    if (Number.isFinite(wakeAt)) {
      let retryDelay = 5_000;
      const refreshOnWake = () => {
        client
          .listThreads()
          .then((fresh) => {
            if (mountedRef.current) seedThreadMetadataRef.current(fresh);
          })
          .catch((error: unknown) => {
            console.error("snooze wake refresh failed", error);
            if (!mountedRef.current) return;
            snoozeWakeRef.current = setTimeout(refreshOnWake, retryDelay);
            retryDelay = Math.min(retryDelay * 2, 30_000);
          });
      };
      snoozeWakeRef.current = setTimeout(
        refreshOnWake,
        Math.min(wakeAt - Date.now() + 500, 2 ** 31 - 1),
      );
    }
    setThreadsSeeded(true);
    noteGraphThreads(rows);
    noteAgentThreads(rows);
    noteBackgroundThreads(rows.filter((row) => row.background).map((row) => row.threadId));
    setAwaitingThreadIds((prev) => {
      const next = new Set(rows.filter((row) => isWaiting(row)).map((row) => row.threadId));
      return next.size === prev.size && [...next].every((threadId) => prev.has(threadId)) ? prev : next;
    });
    setThreadActivity((prev) => {
      const next = new Map(rows.filter((row) => row.lastActivityAt).map((row) => [row.threadId, row.lastActivityAt]));
      return next.size === prev.size && [...next].every(([id, at]) => prev.get(id) === at) ? prev : next;
    });
    setThreadTitles((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const row of rows) {
        if (next.get(row.threadId) !== row.title) {
          next.set(row.threadId, row.title);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setThreadModels((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const row of rows) {
        if (row.modelId && next.get(row.threadId) !== row.modelId) {
          next.set(row.threadId, row.modelId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // On the first load, land on the most recent persisted conversation without
    // overriding a thread the user already opened.
    if (!didAutoOpenRef.current && activeThreadIdRef.current === null && activeTodoIdRef.current === null) {
      didAutoOpenRef.current = true;
      const waiting = rows.filter((row) => isWaiting(row) && (!row.background || row.todoId));
      const threadId = initialThreadId(waiting.length > 0 ? waiting : rows.filter((row) => !row.background));
      const waitingTodo = rows.find((row) => row.threadId === threadId && row.background)?.todoId;
      if (waitingTodo) {
        setActiveTodoId(waitingTodo);
      } else if (threadId) {
        setOpenedThreads((prev) =>
          prev.has(threadId) ? prev : new Set(prev).add(threadId),
        );
        setActiveThreadId(threadId);
      }
    }
  }, [client, noteAgentThreads, noteBackgroundThreads, noteGraphThreads]);

  // The thread-change stream also reports Todo edits, including the orchestrator's.
  const onMetadataChanged = useCallback(() => {
    refreshTodos().catch((error: unknown) => console.error("todo refresh failed", error));
  }, [refreshTodos]);
  // Outside the Inbox no Sidebar follows the stream, so the Todos view follows it itself.
  const viewingTodos = view === "todos";
  seedThreadMetadataRef.current = seedThreadMetadata;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(snoozeWakeRef.current);
    };
  }, []);

  useEffect(() => {
    if (!viewingTodos) return;
    return subscribeSidebarRefresh(
      client,
      () => Promise.all([refreshTodos(), client.listThreads().then(seedThreadMetadata)]),
      (message, error) => console.error(message, error),
    );
  }, [client, refreshTodos, seedThreadMetadata, viewingTodos]);

  useEffect(() => {
    const known = knownWorkThreads(todos.todos);
    noteAgentThreads(known);
    noteBackgroundThreads(known.map((entry) => entry.threadId));
  }, [todos.todos, noteAgentThreads, noteBackgroundThreads]);

  // Only the active pane renders; every thread's run remains owned by the store.
  // A thread is in this set once opened from a persisted source, meaning it should
  // hydrate on mount; a brand-new chat is the active thread but stays out until it persists.
  const [openedThreads, setOpenedThreads] = useState<Set<string>>(() => new Set());
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [revealToken, setRevealToken] = useState(0);
  const threadTitlesRef = useRef(threadTitles);
  threadTitlesRef.current = threadTitles;
  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const didAutoOpenRef = useRef(false);
  const [searchTarget, setSearchTarget] = useState<{
    threadId: string;
    messageId: string;
    token: number;
  } | null>(null);
  const searchTargetToken = useRef(0);
  const [threadCount, setThreadCount] = useState(0);
  const [threadsSeeded, setThreadsSeeded] = useState(false);
  const waitingTodoCount = useMemo(
    () => todos.todos.filter((todo) => todo.attention?.kind === "waiting").length,
    [todos.todos],
  );
  const waitingCount = threadCount + waitingTodoCount;
  const baseTitleRef = useRef(document.title);
  useEffect(() => {
    document.title = waitingCount > 0 ? `(${waitingCount}) ${baseTitleRef.current}` : baseTitleRef.current;
  }, [waitingCount]);
  const notify = useAppToast();
  const [showRail, setShowRail] = useState(false);

  const isMobile = useIsMobile();
  const [mobileListVisible, setMobileListVisible] = useState(true);
  const [tabReselectToken, setTabReselectToken] = useState(0);

  const focus = useChatFocus();
  const { composerRef, listRef, focusComposer, focusList } = focus;
  const shouldFocusComposerRef = useRef(false);
  const { cycler: history } = usePromptHistory();

  const openThread = useCallback((threadId: string, hydrate: boolean) => {
    setActiveTodoId(null);
    if (hydrate) setOpenedThreads((prev) => (prev.has(threadId) ? prev : new Set(prev).add(threadId)));
    setActiveThreadId(threadId);
    setRevealToken((n) => n + 1);
    setMobileListVisible(false);
  }, []);

  const todosRef = useRef(todos.todos);
  todosRef.current = todos.todos;
  const onSelectTodo = useCallback((todoId: string) => {
    setSearchTarget(null);
    setActiveTodoId(todoId);
    setActiveThreadId(null);
    setRevealToken((n) => n + 1);
    setMobileListVisible(false);
  }, []);
  const openNotifiedThread = useCallback(
    (threadId: string) => {
      setView("inbox");
      setSearchTarget(null);
      const todo = backgroundThreadIds.has(threadId) ? todoForThread(todosRef.current, threadId) : undefined;
      if (todo) onSelectTodo(todo.id);
      else openThread(threadId, true);
    },
    [openThread, onSelectTodo, backgroundThreadIds],
  );
  // A thread that starts waiting on the user while they are elsewhere is easy to miss in a count.
  const snoozeActive = useCallback(
    async (until: string) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      try {
        await client.snoozeThread(threadId, until);
        notify({
          title: `Snoozed until ${formatSnoozeTime(until)}`,
          tone: "success",
          action: {
            label: "Undo",
            onSelect: () =>
              void client.snoozeThread(threadId, null).catch((error: unknown) => {
                notify({
                  title: "Could not undo snooze",
                  description: error instanceof Error ? error.message : undefined,
                  tone: "error",
                });
              }),
          },
        });
      } catch (error) {
        notify({ title: "Could not snooze", description: error instanceof Error ? error.message : undefined, tone: "error" });
      }
    },
    [client, notify],
  );
  useHotkey(
    "app.snoozeThread",
    () => {
      const [later] = snoozePresets();
      if (later) void snoozeActive(later.until);
    },
    {
      enabled:
        view === "inbox" &&
        activeThreadId !== null &&
        awaitingThreadIds.has(activeThreadId) &&
        !backgroundThreadIds.has(activeThreadId),
    },
  );
  const activeTodo = activeTodoId ? todos.todos.find((todo) => todo.id === activeTodoId) : undefined;
  const inboxTodo = activeThreadId ? undefined : activeTodo;
  // The thread on screen for notification purposes: a shown Todo stands for its work thread.
  const shownThreadId = activeThreadId ?? inboxTodo?.backgroundThreadId ?? null;
  const shownThreadIdRef = useRef(shownThreadId);
  shownThreadIdRef.current = shownThreadId;
  const seenWaitingRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!threadsSeeded) return;
    if (seenWaitingRef.current === null) {
      seenWaitingRef.current = new Set(awaitingThreadIds);
      return;
    }
    for (const threadId of seenWaitingRef.current) {
      if (!awaitingThreadIds.has(threadId)) seenWaitingRef.current.delete(threadId);
    }
    for (const threadId of awaitingThreadIds) {
      if (seenWaitingRef.current.has(threadId)) continue;
      seenWaitingRef.current.add(threadId);
      if (viewRef.current === "inbox" && threadId === shownThreadIdRef.current) continue;
      notify({
        title: `${threadTitles.get(threadId) ?? "A conversation"} is waiting on you`,
        tone: "warning",
        action: { label: "Open", onSelect: () => openNotifiedThread(threadId) },
      });
    }
  }, [awaitingThreadIds, threadsSeeded, threadTitles, notify, openNotifiedThread]);

  const openTodoThread = useCallback(
    (threadId: string, workThread?: WorkThreadHint) => {
      if (workThread) {
        noteAgentThreads([{ threadId, agentId: workThread.agentId }]);
        noteBackgroundThreads([threadId]);
        setThreadTitles((prev) =>
          prev.has(threadId) ? prev : new Map(prev).set(threadId, workThread.title),
        );
      }
      // A work thread's transcript keeps its Todo for "Back to todo"; an origin conversation is just opened.
      const todo = workThread ? todoForThread(todosRef.current, threadId) : undefined;
      setView("inbox");
      setSearchTarget(null);
      openThread(threadId, true);
      if (todo) setActiveTodoId(todo.id);
    },
    [noteAgentThreads, noteBackgroundThreads, openThread],
  );
  const desktopNotifications = useDesktopNotifications(
    openNotifiedThread,
    shownThreadId,
  );
  const pushNotifications = usePushNotifications(client, openNotifiedThread, shownThreadId);
  // Counted from the same inputs as the pushed badge, and kept here because App outlives every view.
  useAppBadge(
    useMemo(() => {
      if (badgeThreads === undefined || (todos.loading && todos.todos.length === 0)) return undefined;
      return attentionCount(
        badgeThreads.map((t) => (t.threadId === shownThreadId ? { ...t, unread: false } : t)),
        todos.todos,
      );
    }, [badgeThreads, todos.loading, todos.todos, shownThreadId]),
  );

  const onSelectThread = useCallback((threadId: string) => {
    setSearchTarget(null);
    setActiveTodoId(null);
    setActiveThreadId(threadId);
    setRevealToken((n) => n + 1);
    setMobileListVisible(false);
  }, []);

  const onBackToList = useCallback(() => setMobileListVisible(true), []);

  const showMobileList = mobileListVisible || (activeThreadId === null && activeTodo === undefined);

  // The mobile rail is a per-conversation drawer: close it on entering mobile and
  // whenever the list shows, so it never reopens over the next thread unasked.
  useEffect(() => {
    if (isMobile && showMobileList) {
      setShowRail(false);
    }
  }, [isMobile, showMobileList]);

  useEffect(() => {
    const narrowLayout = window.matchMedia("(max-width: 1180px)");
    const collapseRail = () => {
      if (narrowLayout.matches) setShowRail(false);
    };
    collapseRail();
    narrowLayout.addEventListener("change", collapseRail);
    return () => narrowLayout.removeEventListener("change", collapseRail);
  }, []);

  // A feature disabled while its view is open must not strand the user there.
  useEffect(() => {
    if (view === "memories" && !features.enableMemories) setView("inbox");
  }, [view, features.enableMemories]);

  const onNewChat = useCallback((folderId?: string) => {
    shouldFocusComposerRef.current = true;
    setSearchTarget(null);
    setView("inbox");
    const current = activeThreadIdRef.current;
    if (
      current !== null &&
      blankDraftsRef.current.has(current) &&
      !threadTitlesRef.current.has(current) &&
      !runningThreadIdsRef.current.includes(current)
    ) {
      setThreadDrafts((prev) => {
        const existing = prev.get(current);
        if ((existing?.folderId ?? undefined) === folderId) return prev;
        const next = new Map(prev);
        const { folderId: _previousFolder, ...rest } = existing ?? {};
        if (folderId) next.set(current, { ...rest, folderId });
        else if (Object.keys(rest).length > 0) next.set(current, rest);
        else next.delete(current);
        return next;
      });
      setRevealToken((n) => n + 1);
      setMobileListVisible(false);
      focusComposer();
      return;
    }
    const threadId = freshThreadId();
    blankDraftsRef.current.add(threadId);
    if (folderId) setThreadDrafts((prev) => new Map(prev).set(threadId, { folderId }));
    openThread(threadId, false);
  }, [openThread, focusComposer]);

  const setDraftRecipient = useCallback((threadId: string, agentId: string | undefined) => {
    setThreadDrafts((prev) => {
      const { agentId: _previous, ...rest } = prev.get(threadId) ?? {};
      return new Map(prev).set(threadId, agentId ? { ...rest, agentId } : rest);
    });
  }, []);

  /** Creates a drafted thread with its folder and recipient; only a recipient failure blocks the send. */
  const createDraftedThread = useCallback(
    async (threadId: string) => {
      const draft = threadDraftsRef.current.get(threadId);
      if (!draft?.folderId && !draft?.agentId) return;
      try {
        await client.createThread(threadId, draft.folderId, draft.agentId);
      } catch (error) {
        if (draft.agentId) throw error;
        console.error("create thread in folder failed", error);
      }
      if (draft.agentId) noteAgentThreads([{ threadId, agentId: draft.agentId }]);
      setThreadDrafts((prev) => {
        if (!prev.has(threadId)) return prev;
        const next = new Map(prev);
        next.delete(threadId);
        return next;
      });
    },
    [client, noteAgentThreads],
  );

  const onMessageAgent = useCallback(
    (agentId: string) => {
      shouldFocusComposerRef.current = true;
      setSearchTarget(null);
      setView("inbox");
      const threadId = freshThreadId();
      blankDraftsRef.current.add(threadId);
      setThreadDrafts((prev) => new Map(prev).set(threadId, { agentId }));
      openThread(threadId, false);
    },
    [openThread],
  );

  const onOpenSearchHit = useCallback(
    (hit: SearchHit) => {
      searchTargetToken.current += 1;
      setSearchTarget({
        threadId: hit.threadId,
        messageId: hit.messageId,
        token: searchTargetToken.current,
      });
      openThread(hit.threadId, true);
    },
    [openThread],
  );
  const onOpenGraphRun = useCallback(
    (run: ThreadInfo) => {
      noteGraphThreads([run]);
      setThreadTitles((prev) =>
        prev.get(run.threadId) === run.title ? prev : new Map(prev).set(run.threadId, run.title),
      );
      setSearchTarget(null);
      setView("inbox");
      openThread(run.threadId, true);
    },
    [noteGraphThreads, openThread],
  );

  const onSearchTargetHandled = useCallback((token: number) => {
    setSearchTarget((current) => (current?.token === token ? null : current));
  }, []);

  useEffect(() => {
    if (!shouldFocusComposerRef.current || view !== "inbox" || activeThreadId === null) return;
    shouldFocusComposerRef.current = false;
    focusComposer();
  }, [activeThreadId, focusComposer, view]);

  const onThreadDeleted = useCallback((threadId: string) => {
    protocolStreamStore.disposeThread(threadId);
    composerDraftStore.discard(threadId);
    setOpenedThreads((prev) => {
      if (!prev.has(threadId)) return prev;
      const next = new Set(prev);
      next.delete(threadId);
      return next;
    });
    setActiveThreadId((active) => activeSelectionAfterDelete(active, threadId));
    setThreadTitles((prev) => {
      if (!prev.has(threadId)) return prev;
      const next = new Map(prev);
      next.delete(threadId);
      return next;
    });
    setThreadModels((prev) => {
      if (!prev.has(threadId)) return prev;
      const next = new Map(prev);
      next.delete(threadId);
      return next;
    });
    setSelectedThreadModels((prev) => {
      if (!prev.has(threadId)) return prev;
      const next = new Map(prev);
      next.delete(threadId);
      return next;
    });
  }, []);

  // Another client can change provider settings, and Save writes back every field.
  const refreshProviders = providersAdmin.refresh;
  useEffect(() => {
    if (view !== "settings") return;
    const refresh = () => void refreshProviders().catch(() => undefined);
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [view, refreshProviders]);

  const [setupOpen, setSetupOpen] = useState(false);
  const [setupSkipped, setSetupSkipped] = useState(readSetupSkipped);
  const offerSetup = shouldOpenSetup({
    inference: serverStatus?.inference,
    providers: providersAdmin.providers,
    threadCount: badgeThreads?.length,
    skipped: setupSkipped,
  });
  // Latched: saving a provider partway through makes the offer false.
  useEffect(() => {
    if (offerSetup) setSetupOpen(true);
  }, [offerSetup]);
  const closeSetup = useCallback(() => {
    rememberSetupSkipped();
    setSetupSkipped(true);
    setSetupOpen(false);
  }, []);
  const openSetup = useCallback(() => setSetupOpen(true), []);
  const setupNotice = composerSetup(serverStatus?.inference, providersAdmin.providers);

  const [helpOpen, setHelpOpen] = useState(false);
  const openSettings = useCallback(() => setView("settings"), []);
  const openConnectionSettings = useCallback(() => {
    setSettingsCategory("connection");
    setView("settings");
  }, []);
  const openModelSettings = useCallback(() => {
    setSettingsCategory("providers");
    setView("settings");
  }, []);
  useHotkey("app.toggleRail", useCallback(() => setShowRail((v) => !v), []));
  useHotkey("app.newChat", useCallback(() => void onNewChat(), [onNewChat]));
  useHotkey("app.toggleHelp", useCallback(() => setHelpOpen((v) => !v), []));
  useHotkey("app.openSettings", openSettings);
  const onRename = useCallback(
    async (threadId: string, title: string) => {
      const updated = await client.setThreadTitle(threadId, title);
      setThreadTitles((prev) => new Map(prev).set(threadId, updated.title));
    },
    [client],
  );
  const onFork = useCallback(
    async (threadId: string, messageIndex: number, recipient?: RecipientOption) => {
      try {
        const fork = await client.forkThread(threadId, {
          messageIndex,
          ...(recipient ? { agentId: recipient.id ?? null } : {}),
        });
        noteAgentThreads([fork]);
        setThreadTitles((prev) => new Map(prev).set(fork.threadId, fork.title));
        const modelId = fork.modelId;
        if (modelId) {
          setThreadModels((prev) => new Map(prev).set(fork.threadId, modelId));
        }
        openThread(fork.threadId, true);
      } catch (error) {
        notify({
          title: "Could not forward conversation",
          description: errorMessage(error),
          tone: "error",
        });
      }
    },
    [client, noteAgentThreads, notify, openThread],
  );

  const activeThreadTitle = activeThreadId
    ? (threadTitles.get(activeThreadId) ?? DEFAULT_TITLE)
    : undefined;
  const activeModelId = activeThreadId
    ? selectedThreadModels.get(activeThreadId) ??
      threadModels.get(activeThreadId) ??
      selectableModels.default
    : undefined;
  const activeModel = selectableModels.models.find((model) => model.id === activeModelId);

  const activeGraphId = activeThreadId ? threadGraphIds.get(activeThreadId) : undefined;
  const activeDraft = activeThreadId ? threadDrafts.get(activeThreadId) : undefined;
  const activeAgentId = activeThreadId
    ? (threadAgentIds.get(activeThreadId) ?? activeDraft?.agentId)
    : undefined;
  const catalogAgents = agentsAdmin.agents.agents;
  const todoItems = useMemo(
    () =>
      inboxTodoItems(
        todos.todos,
        (id) => ownerDisplayName(id, catalogAgents),
        activeTodoId ?? undefined,
      ),
    [todos.todos, catalogAgents, activeTodoId],
  );
  const activeAgent = useMemo(
    () => threadAgent(activeAgentId, catalogAgents, agent),
    [activeAgentId, agent, catalogAgents],
  );
  const recipients = useMemo(
    () => recipientOptions(catalogAgents, agent.name),
    [agent.name, catalogAgents],
  );
  const forwardTo = useMemo(
    () => forwardOptions(recipients, catalogAgents, activeAgentId),
    [activeAgentId, catalogAgents, recipients],
  );
  const activePersisted =
    activeThreadId !== null &&
    (threadTitles.has(activeThreadId) || threadAgentIds.has(activeThreadId));
  const active = useThreadMeta(activeGraphId ? null : activeThreadId);
  const railVisible = showRail && !activeGraphId;
  const [railElement, setRailElement] = useState<HTMLElement | null>(null);
  useSwipeBack(railElement, {
    enabled: isMobile && railVisible,
    onBack: () => setShowRail(false),
  });
  const delegations = active.delegations;
  const status = active.status;
  const isRunning = status === "streaming";

  return (
    <TooltipProvider>
      <AgentNamesContext.Provider value={agentNames}>
      <TabReselectContext.Provider value={tabReselectToken}>
      <div className="app has-sidebar">
        <VersionMismatchBanner status={serverStatus} />
        <div className="body">
          <AppNavigation
            view={view}
            enableMemories={features.enableMemories}
            onViewChange={(nextView) => {
              if (nextView === view) {
                if (!isMobile) return;
                if (view === "inbox") onBackToList();
                setTabReselectToken((n) => n + 1);
                return;
              }
              setRevealToken(0);
              setView(nextView);
            }}
          />

          {view === "todos" ? (
            <div className="module-hub">
              <TodosModule
                key={todoFocus?.token ?? 0}
                {...(todoFocus ? { focusId: todoFocus.id } : {})}
                todos={todos.todos}
                threadTitles={threadTitles}
                agents={catalogAgents}
                awaitingThreadIds={awaitingThreadIds}
                threadActivity={threadActivity}
                onCreate={todos.create}
                onUpdate={todos.update}
                onDelete={todos.remove}
                onComment={todos.comment}
                loadTodo={todos.load}
                onOpenThread={openTodoThread}
              />
            </div>
          ) : view === "routines" ? (
            <div className="module-hub">
              <TriggerModule
                key={routinesTab}
                kind={routinesTab}
                onKindChange={setRoutinesTab}
                apiBase={apiBase}
                defaultTimezone={serverStatus?.timezone}
                triggers={triggers.triggers}
                graphs={graphs.listing.graphs}
                graphsLoaded={graphs.loaded}
                agents={catalogAgents}
                onOpenGraph={openGraph}
                loading={triggers.loading}
                onCreate={triggers.create}
                onUpdate={triggers.update}
                onDelete={triggers.remove}
                onRun={triggers.run}
              />
            </div>
          ) : view === "graphs" ? (
            <div className="module-hub">
              <GraphsModule
                key={graphFocus?.token ?? 0}
                {...(graphFocus ? { focusId: graphFocus.id } : {})}
                client={client}
                listing={graphs.listing}
                onOpenRun={onOpenGraphRun}
                onSave={graphs.save}
                onCreate={graphs.create}
                onDelete={graphs.remove}
                onGenerate={graphs.generate}
                onOpenPlugin={openPlugin}
              />
            </div>
          ) : view === "memories" ? (
            <div className="module-hub">
              <MemoriesModule
                memories={memoriesAdmin.memories}
                onCreate={memoriesAdmin.create}
                onUpdate={memoriesAdmin.update}
                onDelete={memoriesAdmin.remove}
                onGetContent={memoriesAdmin.getContent}
              />
            </div>
          ) : view === "agents" ? (
            <div className="module-hub">
              <AgentsModule
                key={newAgentSeed?.token ?? 0}
                {...(newAgentSeed ? { newAgentTools: newAgentSeed.tools } : {})}
                agents={agentsAdmin.agents}
                tools={agentsAdmin.tools}
                models={selectableModels}
                favoriteModels={favoriteModels}
                skills={skillsAdmin.skills}
                onCreate={agentsAdmin.create}
                onUpdate={agentsAdmin.update}
                onSetEnabled={agentsAdmin.setEnabled}
                onDelete={agentsAdmin.remove}
                onGetDefinition={agentsAdmin.getDefinition}
                onGenerate={agentsAdmin.generate}
                onOpenPlugin={openPlugin}
                onMessage={onMessageAgent}
                todosFor={(agentId) =>
                  todos.todos
                    .filter((todo) => todo.owner === agentId)
                    .sort((a, b) => Number(a.completed) - Number(b.completed))
                    .map((todo) => ({
                      id: todo.id,
                      title: todo.title,
                      completed: todo.completed,
                      waiting: todo.backgroundThreadId !== undefined && awaitingThreadIds.has(todo.backgroundThreadId),
                    }))
                }
                onOpenTodo={openTodo}
                onGetMemory={(id) => client.getAgentMemory(id)}
                onSaveMemory={(id, content) => client.setAgentMemory(id, content)}
              />
            </div>
          ) : view === "skills" ? (
            <div className="module-hub">
              <SkillsModule
                skills={skillsAdmin.skills}
                onCreate={skillsAdmin.create}
                onImport={skillsAdmin.importSkill}
                onUpdate={skillsAdmin.update}
                onSetEnabled={skillsAdmin.setEnabled}
                onDelete={skillsAdmin.remove}
                onGetBundle={skillsAdmin.getBundle}
                onGenerate={skillsAdmin.generate}
                onOpenPlugin={openPlugin}
              />
            </div>
          ) : view === "mcp" ? (
            <div className="module-hub">
              <McpServersModule
                servers={mcpAdmin.servers}
                onCreate={mcpAdmin.create}
                onUpdate={mcpAdmin.update}
                onSetEnabled={mcpAdmin.setEnabled}
                onReconnect={mcpAdmin.reconnect}
                onDelete={mcpAdmin.remove}
                onGetDoc={mcpAdmin.getDoc}
                onGetTools={mcpAdmin.getTools}
                onOpenPlugin={openPlugin}
                onCreateAgent={createAgentForMcpServer}
              />
            </div>
          ) : view === "plugins" ? (
            <div className="module-hub">
              <PluginsModule
                key={pluginFocus}
                plugins={pluginsAdmin.plugins}
                focusName={pluginFocus}
                onOpenAgents={() => setView("agents")}
                onOpenSkills={() => setView("skills")}
                onOpenMcpServers={() => setView("mcp")}
                onOpenGraphs={() => setView("graphs")}
                onImport={pluginsAdmin.importPlugin}
                onDelete={pluginsAdmin.remove}
                onRefresh={pluginsAdmin.refreshPlugin}
              />
            </div>
          ) : view === "logs" ? (
            <div className="module-hub">
              <LogsModule client={client} />
            </div>
          ) : view === "settings" ? (
            <div className="module-hub">
              <SettingsModule
                client={client}
                theme={theme.preference}
                onThemeChange={theme.setPreference}
                palette={palette.value}
                onPaletteChange={palette.setPalette}
                persona={persona.value}
                personaStatus={persona.status}
                onPersonaChange={persona.setValue}
                onPersonaSave={persona.save}
                providers={providersAdmin.providers}
                models={selectableModels}
                allModels={models}
                defaultModel={providersAdmin.defaultModel}
                onProviderSave={providersAdmin.save}
                onProviderRemove={providersAdmin.remove}
                onLoadProviderFieldOptions={providersAdmin.fieldOptions}
                onRetryModels={retryModels}
                onSetDefaultModel={providersAdmin.setDefault}
                favoriteModels={favoriteModels}
                providerStatuses={serverStatus?.inference.providers}
                enableMemories={features.enableMemories}
                onFeatureToggle={features.setFlag}
                maxToolCalls={agentSettings.maxToolCalls}
                maxSubagentToolCalls={agentSettings.maxSubagentToolCalls}
                onToolCallLimitChange={agentSettings.setToolCallLimit}
                notificationsAvailable={desktopNotifications !== undefined}
                notifyOnRunCompletion={
                  desktopNotifications?.notifyOnRunCompletion ?? true
                }
                notifyOnActionRequired={
                  desktopNotifications?.notifyOnActionRequired ?? true
                }
                onNotificationToggle={(key, value) =>
                  desktopNotifications?.setPreference(key, value)
                }
                pushNotifications={pushNotifications}
                category={settingsCategory}
                onCategoryChange={setSettingsCategory}
                connection={desktopConnection}
                runningCount={runningThreadIds.length}
              />
            </div>
          ) : setupOpen ? (
            <FirstRunSetup
              providers={providersAdmin.providers}
              allModels={models}
              onSave={providersAdmin.save}
              onLoadFieldOptions={providersAdmin.fieldOptions}
              onRetryModels={retryModels}
              onTestModel={(model) => client.testModel(model)}
              onSetDefault={providersAdmin.setDefault}
              favoriteModels={favoriteModels}
              onSkip={closeSetup}
              onStart={() => {
                closeSetup();
                if (!activeThreadId) onNewChat();
              }}
            />
          ) : (
            <MasterDetailLayout
              className="inbox-module"
              bodyClassName="inbox-body"
              detailAs="main"
              detailClassName="content"
              detailScroll={false}
              detailOpen={!showMobileList}
              canSwipeBack={!railVisible}
              onBack={onBackToList}
              header={
                <ModuleHeader icon={<Inbox size={18} />} title={L.inboxSection} count={waitingCount}>
                  <span className="module-header-spacer" />
                  {!activeGraphId && !isMobile && (
                    <button
                      type="button"
                      className={`rail-toggle${showRail ? " active" : ""}`}
                      title={showRail ? "Hide activity" : "Show activity"}
                      aria-pressed={showRail}
                      onClick={() => setShowRail((v) => !v)}
                    >
                      <Activity size={15} /> Activity
                      {Object.keys(delegations).length > 0 && (
                        <span className="rail-toggle-indicator" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </ModuleHeader>
              }
              list={
                <Sidebar
                  client={client}
                  openedThreads={openedThreads}
                  activeThreadId={activeTodo ? todoRowId(activeTodo.id) : activeThreadId}
                  onSelect={onSelectThread}
                  onSelectTodo={onSelectTodo}
                  onNewChat={onNewChat}
                  onOpenThread={(threadId) => openThread(threadId, true)}
                  onOpenSearchHit={onOpenSearchHit}
                  onDeleted={onThreadDeleted}
                  onThreadsLoaded={seedThreadMetadata}
                  onMetadataChanged={onMetadataChanged}
                  threadTitles={threadTitles}
                  threadTodos={threadTodos}
                  todoItems={todoItems}
                  awaitingThreadIds={awaitingThreadIds}
                  backgroundThreadIds={backgroundThreadIds}
                  revealToken={revealToken}
                  listRef={listRef}
                  onFocusComposer={focusComposer}
                />
              }
              detail={
                <div className={panesClass(railVisible)}>
                  <section className="chat-pane">
                    {activeThreadId && activeTodo && (
                      <button
                        type="button"
                        className="thread-back-to-todo"
                        onClick={() => onSelectTodo(activeTodo.id)}
                      >
                        <ChevronLeft size={14} aria-hidden="true" />
                        Back to todo: {activeTodo.title}
                      </button>
                    )}
                    <div className="pane-slot" style={{ display: "flex" }}>
                      {inboxTodo ? (
                        <InboxTodoPane
                          key={inboxTodo.id}
                          todo={inboxTodo}
                          threadTitles={threadTitles}
                          agents={catalogAgents}
                          awaitingThreadIds={awaitingThreadIds}
                          threadActivity={threadActivity}
                          onUpdate={todos.update}
                          onDelete={async (id) => {
                            const deleted = await todos.remove(id);
                            if (deleted) setActiveTodoId((active) => (active === id ? null : active));
                            return deleted;
                          }}
                          onComment={todos.comment}
                          loadTodo={todos.load}
                          onOpenThread={openTodoThread}
                          {...(isMobile ? { onBack: onBackToList } : {})}
                        />
                      ) : activeThreadId && activeGraphId ? (
                        <GraphRunPane
                          key={activeThreadId}
                          client={client}
                          threadId={activeThreadId}
                          graphId={activeGraphId}
                          title={activeThreadTitle ?? activeGraphId}
                          onRename={(title) => onRename(activeThreadId, title)}
                          {...(isMobile ? { onBack: onBackToList } : {})}
                          headerActions={
                            awaitingThreadIds.has(activeThreadId) ? (
                              <SnoozeMenu labeled={!isMobile} onSnooze={(until) => void snoozeActive(until)} />
                            ) : undefined
                          }
                        />
                      ) : activeThreadId ? (
                        <ChatPane
                          key={activeThreadId}
                          threadId={activeThreadId}
                          hydrateOnMount={openedThreads.has(activeThreadId)}
                          onFork={onFork}
                          forwardTo={forwardTo}
                          currentAgentId={activeAgentId}
                          agent={activeAgent}
                          {...(!activePersisted
                            ? {
                                recipient: {
                                  options: recipients,
                                  ...(activeDraft?.agentId ? { value: activeDraft.agentId } : {}),
                                  onChange: (agentId: string | undefined) =>
                                    setDraftRecipient(activeThreadId, agentId),
                                },
                                beforeFirstSend: () => createDraftedThread(activeThreadId),
                              }
                            : activeAgentId
                              ? { recipient: {} }
                              : {})}
                          onRename={(title) => onRename(activeThreadId, title)}
                          models={selectableModels}
                          initialModel={activeModelId}
                          favoriteModels={favoriteModels}
                          onOpenModelSettings={openModelSettings}
                          {...(setupNotice ? { setup: { ...setupNotice, onOpen: openSetup } } : {})}
                          onModelChange={(modelId) => {
                            setSelectedThreadModels((prev) => {
                              if (prev.get(activeThreadId) === modelId) return prev;
                              return new Map(prev).set(activeThreadId, modelId);
                            });
                          }}
                          client={client}
                          title={activeThreadTitle}
                          composerRef={composerRef}
                          onComposerEscape={focusList}
                          history={history}
                          onBack={isMobile ? onBackToList : undefined}
                          searchTarget={
                            searchTarget?.threadId === activeThreadId ? searchTarget : undefined
                          }
                          onSearchTargetHandled={onSearchTargetHandled}
                          {...(backgroundThreadIds.has(activeThreadId)
                            ? {
                                workThread: {
                                  owned: workThreadOwned(todoForThread(todos.todos, activeThreadId), activeThreadId, activeAgentId, todos.loading),
                                  onOpenTodo: () => {
                                    const todo = todoForThread(todos.todos, activeThreadId);
                                    if (todo) onSelectTodo(todo.id);
                                    else setView("todos");
                                  },
                                },
                              }
                            : {})}
                          headerActions={
                            <>
                              {awaitingThreadIds.has(activeThreadId) && !backgroundThreadIds.has(activeThreadId) && (
                                <SnoozeMenu labeled={!isMobile} onSnooze={(until) => void snoozeActive(until)} />
                              )}
                              {threadTitles.has(activeThreadId) &&
                                !backgroundThreadIds.has(activeThreadId) && (
                                <FlagThreadButton
                                  todo={openTodoForThread(todos.todos, activeThreadId)}
                                  compact={isMobile}
                                  onFlag={() => todos.create(flagThreadInput(activeThreadId, activeThreadTitle))}
                                  onOpenTodo={openTodo}
                                />
                              )}
                              {isMobile && (
                                <button
                                  type="button"
                                  className={`rail-toggle icon-only${showRail ? " active" : ""}`}
                                  title={showRail ? "Hide activity" : "Show activity"}
                                  aria-label={showRail ? "Hide activity" : "Show activity"}
                                  aria-pressed={showRail}
                                  onClick={() => setShowRail((v) => !v)}
                                >
                                  <Activity size={16} />
                                  {Object.keys(delegations).length > 0 && (
                                    <span className="rail-toggle-indicator" aria-hidden="true" />
                                  )}
                                </button>
                              )}
                            </>
                          }
                        />
                      ) : (
                        <NoConversation />
                      )}
                    </div>
                  </section>
                  {isMobile && railVisible && (
                    <div
                      className="pane-drawer-backdrop"
                      aria-hidden="true"
                      onClick={() => setShowRail(false)}
                    />
                  )}
                  {railVisible && (
                    <aside className="rail-pane" ref={setRailElement}>
                      <ActivityRail
                        delegations={delegations}
                        isRunning={isRunning}
                        threadId={activeThreadId}
                        onClose={() => setShowRail(false)}
                      />
                    </aside>
                  )}
                </div>
              }
            />
          )}
        </div>

        <HotkeyHelp open={helpOpen} onClose={() => setHelpOpen(false)} />

        <StatusBar
          status={serverStatus}
          reachable={serverReachable}
          contextWindow={activeModel?.contextWindow}
          usage={active.usage}
          showContextUsage={
            view === "inbox" && activeThreadId !== null && (!isMobile || !showMobileList)
          }
          connection={desktopConnection?.state}
          onOpenConnection={
            desktopConnection ? openConnectionSettings : undefined
          }
          onOpenShortcuts={() => setHelpOpen(true)}
        />
      </div>
      </TabReselectContext.Provider>
      </AgentNamesContext.Provider>
    </TooltipProvider>
  );
}
