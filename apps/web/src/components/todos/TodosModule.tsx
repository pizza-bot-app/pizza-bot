import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Todo, TodoAssignment, TodoCreateInput, TodoPatch } from "@pizza-bot/core";
import { errorMessage, type AgentCatalogEntryInfo } from "@/api-client";
import {
  AlarmClock,
  Bot,
  CalendarDays,
  Circle,
  CircleCheck,
  Hourglass,
  ListTodo,
  MessageSquare,
  Plus,
  Star,
  Workflow,
} from "lucide-react";
import { ModuleHeader } from "../ModuleHeader.js";
import { useAppToast } from "../AppToast.js";
import { useIsMobile } from "../../use-is-mobile.js";
import {
  SELECTABLE_LIST_ZONE,
  useSelectableListNavigation,
} from "../../use-selectable-list-navigation.js";
import {
  TODO_VIEWS,
  dueLabel,
  isOverdue,
  localToday,
  msUntilLocalMidnight,
  stepProgress,
  todoViewCounts,
  todosInView,
  type TodoView,
} from "../../lib/todo-views.js";
import { L } from "../../lexicon.js";
import { activeSnooze, graphIdOf, ownerValue, todosAwaitingUser, whenLabel } from "../../lib/todo-ownership.js";
import { TodoDetail, ownerDisplayName, type WorkThreadHint } from "./TodoDetail.js";
import type { TodoGraphOption } from "./TodoAssignment.js";

export interface TodosModuleProps {
  todos: Todo[];
  threadTitles: ReadonlyMap<string, string>;
  agents?: readonly AgentCatalogEntryInfo[];
  graphs?: readonly TodoGraphOption[];
  automationsEnabled?: boolean;
  /** Threads currently paused on the user; marks the Todos whose work thread is among them. */
  awaitingThreadIds?: ReadonlySet<string>;
  /** Last activity per thread, to tell a todo's linked conversations apart. */
  threadActivity?: ReadonlyMap<string, string>;
  /** Initially selected Todo; remount the module to focus another. */
  focusId?: string;
  today?: string;
  onCreate: (input: TodoCreateInput) => Promise<Todo>;
  onUpdate: (id: string, patch: TodoPatch & TodoAssignment) => Promise<Todo>;
  onDelete: (id: string) => Promise<boolean>;
  onUnlinkThread: (id: string, threadId: string) => Promise<Todo>;
  onCheckIn?: (id: string) => Promise<unknown>;
  onComment?: (id: string, text: string) => Promise<unknown>;
  onOpenThread: (threadId: string, workThread?: WorkThreadHint) => void;
}

const NO_AGENTS: readonly AgentCatalogEntryInfo[] = [];
const NO_GRAPHS: readonly TodoGraphOption[] = [];
const NO_THREADS: ReadonlySet<string> = new Set();

const VIEW_LABELS: Record<TodoView, string> = {
  today: L.todoViewToday,
  planned: L.todoViewPlanned,
  important: L.todoViewImportant,
  all: L.todoViewAll,
  completed: L.todoViewCompleted,
};

const EMPTY_SUB: Record<TodoView, string> = {
  today: "Todos due today or overdue appear here.",
  planned: "Todos with a due date appear here.",
  important: "Star a todo to mark it important.",
  all: "Add a todo above, or flag a conversation from its header.",
  completed: "Completed todos appear here.",
};

/** A quick add inherits the view's meaning so the new row stays visible. */
function quickAddDefaults(view: TodoView, today: string): Partial<TodoCreateInput> {
  if (view === "today" || view === "planned") return { dueDate: today };
  if (view === "important") return { importance: "high" };
  return {};
}

export function TodosModule({
  todos,
  threadTitles,
  agents = NO_AGENTS,
  graphs = NO_GRAPHS,
  automationsEnabled = true,
  awaitingThreadIds = NO_THREADS,
  threadActivity,
  focusId,
  today: todayOverride,
  onCreate,
  onUpdate,
  onDelete,
  onUnlinkThread,
  onCheckIn,
  onComment,
  onOpenThread,
}: TodosModuleProps) {
  const notify = useAppToast();
  const isMobile = useIsMobile();
  const [clockToday, setClockToday] = useState(() => localToday());
  useEffect(() => {
    const timer = setTimeout(() => setClockToday(localToday()), msUntilLocalMidnight() + 1_000);
    return () => clearTimeout(timer);
  }, [clockToday]);
  const today = todayOverride ?? clockToday;
  const [view, setView] = useState<TodoView>("all");
  const [selectedId, setSelectedId] = useState<string | null>(focusId ?? null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);

  const rows = useMemo(() => todosInView(todos, view, today), [todos, view, today]);
  const counts = useMemo(() => todoViewCounts(todos, today), [todos, today]);
  const selected = todos.find((todo) => todo.id === selectedId) ?? null;
  const waiting = useMemo(() => todosAwaitingUser(todos, awaitingThreadIds), [todos, awaitingThreadIds]);
  const ownerName = (id: string) => ownerDisplayName(id, agents, graphs);
  const titleOf = (id: string) => todos.find((todo) => todo.id === id)?.title;

  const listNavigation = useSelectableListNavigation({
    itemIds: rows.map((todo) => todo.id),
    selectedId,
    onSelect: setSelectedId,
    searchEnabled: false,
  });

  const report = (title: string, error: unknown) =>
    notify({ title, description: errorMessage(error), tone: "error" });

  const update = async (id: string, patch: TodoPatch & TodoAssignment) => {
    try {
      await onUpdate(id, patch);
    } catch (error) {
      report("Could not update todo", error);
    }
  };

  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const openedUnread = selected?.unread ? selected.id : undefined;
  useEffect(() => {
    if (openedUnread) onUpdateRef.current(openedUnread, { unread: false }).catch(() => undefined);
  }, [openedUnread]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const title = draft.trim();
    if (!title || adding) return;
    setAdding(true);
    try {
      await onCreate({ title, ...quickAddDefaults(view, today) });
      setDraft("");
    } catch (error) {
      report("Could not add todo", error);
    } finally {
      setAdding(false);
    }
  };

  const mobileDetailOpen = selected !== null;

  return (
    <div className="module todos-module">
      <ModuleHeader icon={<ListTodo size={18} />} title={L.todosSection} count={counts.all} />
      <div
        className={`module-body${isMobile ? (mobileDetailOpen ? " mobile-detail" : " mobile-list") : ""}`}
      >
        <div className="resource-list todo-list">
          <div className="resource-list-header todo-list-header">
            <div className="segmented todo-views" role="group" aria-label={`${L.todos} views`}>
              {TODO_VIEWS.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={view === key}
                  className={`segmented-btn${view === key ? " active" : ""}`}
                  onClick={() => setView(key)}
                >
                  {VIEW_LABELS[key]}
                  {key !== "completed" && counts[key] > 0 && (
                    <span className="segmented-count">{counts[key]}</span>
                  )}
                </button>
              ))}
            </div>
            {view !== "completed" && (
              <form className="todo-quick-add" onSubmit={(event) => void add(event)}>
                <Plus size={16} className="todo-quick-add-icon" aria-hidden="true" />
                <input
                  className="sidebar-search"
                  aria-label={L.addTodoPlaceholder}
                  placeholder={L.addTodoPlaceholder}
                  value={draft}
                  maxLength={200}
                  disabled={adding}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </form>
            )}
          </div>

          <div className="resource-list-scroll">
            {rows.length === 0 ? (
              <div className="sidebar-empty">
                <div className="sidebar-empty-title">{L.noTodos}</div>
                <div className="sidebar-empty-sub">{EMPTY_SUB[view]}</div>
              </div>
            ) : (
              <ul
                className="resource-rows"
                aria-label={`${VIEW_LABELS[view]} ${L.todos.toLowerCase()}`}
                data-hotkey-zone={SELECTABLE_LIST_ZONE}
                tabIndex={-1}
                ref={listNavigation.setListElement}
              >
                {rows.map((todo) => {
                  const owner = ownerValue(todo);
                  const parentTitle = todo.parentTodoId ? titleOf(todo.parentTodoId) : undefined;
                  return (
                  <li
                    key={todo.id}
                    id={listNavigation.rowId(todo.id)}
                    ref={(element) => listNavigation.setRowElement(todo.id, element)}
                  >
                    <TodoRow
                      onSelect={() => listNavigation.selectItem(todo.id)}
                      todo={todo}
                      today={today}
                      active={todo.id === selectedId}
                      {...(owner ? { ownerName: ownerName(owner), ownerIsGraph: graphIdOf(owner) !== undefined } : {})}
                      {...(parentTitle ? { parentTitle } : {})}
                      waiting={waiting.has(todo.id)}
                      onToggleComplete={() => void update(todo.id, { completed: !todo.completed })}
                      onToggleImportant={() =>
                        void update(todo.id, {
                          importance: todo.importance === "high" ? "normal" : "high",
                        })
                      }
                    />
                  </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <div className="module-detail">
          {selected ? (
            <TodoDetail
              key={selected.id}
              todo={selected}
              today={today}
              threadTitles={threadTitles}
              awaitingThreadIds={awaitingThreadIds}
              {...(threadActivity ? { threadActivity } : {})}
              agents={agents}
              graphs={graphs}
              todos={todos}
              automationsEnabled={automationsEnabled}
              onSelectTodo={setSelectedId}
              onUpdate={(patch) => update(selected.id, patch)}
              onCheckIn={async () => {
                await onCheckIn?.(selected.id);
              }}
              {...(onComment
                ? {
                    onComment: async (text: string) => {
                      await onComment(selected.id, text);
                    },
                  }
                : {})}
              onDelete={async () => {
                await onDelete(selected.id);
                setSelectedId(null);
              }}
              onUnlinkThread={async (threadId) => {
                try {
                  await onUnlinkThread(selected.id, threadId);
                } catch (error) {
                  report("Could not unlink conversation", error);
                }
              }}
              onOpenThread={onOpenThread}
              {...(isMobile ? { onBack: () => setSelectedId(null) } : {})}
            />
          ) : (
            <div className="module-detail-empty">
              <ListTodo size={40} strokeWidth={1} />
              <p>Select a {L.todo.toLowerCase()} to see its details, or add a new one.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TodoRow({
  todo,
  today,
  active,
  ownerName,
  ownerIsGraph = false,
  parentTitle,
  waiting,
  onSelect,
  onToggleComplete,
  onToggleImportant,
}: {
  onSelect: () => void;
  todo: Todo;
  today: string;
  active: boolean;
  ownerName?: string;
  ownerIsGraph?: boolean;
  parentTitle?: string;
  waiting: boolean;
  onToggleComplete: () => void;
  onToggleImportant: () => void;
}) {
  const progress = stepProgress(todo);
  const important = todo.importance === "high";
  const snoozed = activeSnooze(todo.snoozedUntil);
  const hasMeta =
    todo.dueDate !== undefined ||
    progress !== undefined ||
    todo.threadIds.length > 0 ||
    ownerName !== undefined ||
    snoozed !== undefined ||
    waiting;
  return (
    <div
      className={`resource-row todo-row${active ? " active" : ""}${todo.completed ? " completed" : ""}${todo.unread ? " unread" : ""}`}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={todo.completed}
        aria-label={todo.completed ? `Mark “${todo.title}” not completed` : `Complete “${todo.title}”`}
        className="todo-check"
        onClick={(event) => {
          event.stopPropagation();
          onToggleComplete();
        }}
      >
        {todo.completed ? <CircleCheck size={18} /> : <Circle size={18} />}
      </button>
      <button
        type="button"
        className="resource-row-main todo-row-select"
        aria-current={active ? "true" : undefined}
        onClick={onSelect}
      >
        <span className="resource-row-name todo-row-title">
          {todo.unread && <span className="todo-unread-dot" role="img" aria-label={L.todoUnread} />}
          {todo.title}
        </span>
        {parentTitle && <span className="todo-row-parent">↳ {parentTitle}</span>}
        {hasMeta && (
          <span className="todo-row-meta">
            {ownerName && (
              <span className="todo-owner" title={`${L.todoAssignedTo} ${ownerName}`}>
                {ownerIsGraph ? <Workflow size={11} aria-hidden="true" /> : <Bot size={11} aria-hidden="true" />}
                {ownerName}
              </span>
            )}
            {snoozed && (
              <span className="todo-snoozed" title={`${L.todoSnoozedUntil} ${whenLabel(snoozed)}`}>
                <AlarmClock size={11} aria-hidden="true" />
                {whenLabel(snoozed)}
              </span>
            )}
            {waiting && (
              <span className="todo-waiting">
                <Hourglass size={11} aria-hidden="true" />
                {L.todoWaitingForYou}
              </span>
            )}
            {todo.dueDate !== undefined && (
              <span className={`todo-due${isOverdue(todo, today) ? " overdue" : ""}`}>
                <CalendarDays size={12} aria-hidden="true" />
                {dueLabel(todo.dueDate, today)}
              </span>
            )}
            {progress && (
              <span className="todo-steps-progress">
                {progress.done} of {progress.total}
              </span>
            )}
            {todo.threadIds.length > 0 && (
              <span
                className="todo-linked"
                title={`${todo.threadIds.length} linked conversation${todo.threadIds.length === 1 ? "" : "s"}`}
              >
                <MessageSquare size={12} aria-hidden="true" />
                {todo.threadIds.length}
              </span>
            )}
          </span>
        )}
      </button>
      <button
        type="button"
        className={`todo-star${important ? " active" : ""}`}
        aria-pressed={important}
        aria-label={important ? `Remove importance from “${todo.title}”` : `Mark “${todo.title}” important`}
        onClick={(event) => {
          event.stopPropagation();
          onToggleImportant();
        }}
      >
        <Star size={16} fill={important ? "currentColor" : "none"} />
      </button>
    </div>
  );
}
