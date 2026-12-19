import { useEffect, useMemo, useState, type FormEvent } from "react";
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
  Plus,
  Search,
  Star,
  X,
} from "lucide-react";
import { ModuleHeader } from "../ModuleHeader.js";
import { DetailHeader } from "../DetailHeader.js";
import { MasterDetailLayout } from "../MasterDetailLayout.js";
import { SwipeToDelete } from "../SwipeToDelete.js";
import { ConfirmationDialog } from "../ConfirmationDialog.js";
import { useAppToast } from "../AppToast.js";
import { useIsMobile } from "../../use-is-mobile.js";
import { useTabReselect } from "../../use-tab-reselect.js";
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
import { selectionAfterDelete } from "../../lib/list-nav.js";
import { L } from "../../lexicon.js";
import { activeSnooze, whenLabel } from "../../lib/todo-ownership.js";
import { TodoDetail, ownerDisplayName, type WorkThreadHint } from "./TodoDetail.js";
import { useMarkTodoRead } from "./InboxTodoPane.js";

export interface TodosModuleProps {
  todos: Todo[];
  threadTitles: ReadonlyMap<string, string>;
  agents?: readonly AgentCatalogEntryInfo[];
  automationsEnabled?: boolean;
  /** Threads currently paused on the user; marks the Todos whose work thread is among them. */
  awaitingThreadIds?: ReadonlySet<string>;
  /** Last activity per thread, shown beside a Todo's origin conversation. */
  threadActivity?: ReadonlyMap<string, string>;
  /** Initially selected Todo; remount the module to focus another. */
  focusId?: string;
  today?: string;
  onCreate: (input: TodoCreateInput) => Promise<Todo>;
  onUpdate: (id: string, patch: TodoPatch & TodoAssignment) => Promise<Todo>;
  onDelete: (id: string) => Promise<boolean>;
  onComment?: (id: string, text: string) => Promise<unknown>;
  onOpenThread: (threadId: string, workThread?: WorkThreadHint) => void;
  loadTodo?: (id: string) => Promise<Todo>;
}

const NO_AGENTS: readonly AgentCatalogEntryInfo[] = [];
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
  automationsEnabled = true,
  awaitingThreadIds = NO_THREADS,
  threadActivity,
  focusId,
  today: todayOverride,
  onCreate,
  onUpdate,
  onDelete,
  onComment,
  loadTodo,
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
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(focusId ?? null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [swipedTodoId, setSwipedTodoId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Todo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const viewRows = useMemo(() => todosInView(todos, view, today), [todos, view, today]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return viewRows;
    return viewRows.filter(
      (todo) =>
        todo.title.toLowerCase().includes(q) ||
        todo.notes.toLowerCase().includes(q) ||
        todo.steps.some((step) => step.title.toLowerCase().includes(q)),
    );
  }, [viewRows, query]);
  const counts = useMemo(() => todoViewCounts(todos, today), [todos, today]);
  const selected = todos.find((todo) => todo.id === selectedId) ?? null;
  const ownerName = (id: string) => ownerDisplayName(id, agents);

  useEffect(() => {
    if (selectedId !== null || isMobile || rows.length === 0) return;
    setSelectedId(rows[0]!.id);
  }, [selectedId, isMobile, rows]);

  const listNavigation = useSelectableListNavigation({
    itemIds: rows.map((todo) => todo.id),
    selectedId,
    onSelect: (id) => {
      setSwipedTodoId(null);
      setSelectedId(id);
    },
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

  useMarkTodoRead(selected?.unread ? selected.id : undefined, onUpdate);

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

  const confirmSwipeDelete = async () => {
    const target = confirmDelete;
    if (!target || deleting) return;
    const deletedIndex = rows.findIndex((row) => row.id === target.id);
    const replacement =
      target.id === selectedId && !isMobile ? selectionAfterDelete(rows, deletedIndex) : undefined;
    setDeleting(true);
    setDeleteError(null);
    try {
      if (!(await onDelete(target.id))) {
        setDeleteError("The todo could not be deleted.");
        return;
      }
      if (target.id === selectedId) setSelectedId(replacement?.id ?? null);
      setConfirmDelete(null);
      notify({ title: "Todo deleted", tone: "success" });
    } catch (error) {
      setDeleteError(errorMessage(error) ?? "The todo could not be deleted.");
    } finally {
      setDeleting(false);
    }
  };

  useTabReselect(() => {
    if (isMobile) setSelectedId(null);
  });

  return (
    <>
      <MasterDetailLayout
        className="todos-module"
        detailOpen={selected !== null}
        canSwipeBack={selected !== null}
        onBack={() => setSelectedId(null)}
        header={<ModuleHeader icon={<ListTodo size={18} />} title={L.todosSection} count={counts.all} />}
        mobileHeader={
          selected ? (
            <DetailHeader
              backLabel={L.todosSection}
              onBack={() => setSelectedId(null)}
            />
          ) : undefined
        }
        list={
          <div className="resource-list todo-list">
            <div className="resource-list-header todo-list-header">
              {view !== "completed" && (
                <form className="todo-quick-add" onSubmit={(event) => void add(event)}>
                  <Plus size={16} className="todo-quick-add-icon" aria-hidden="true" />
                  <input
                    className="todo-quick-add-input"
                    aria-label={L.addTodoPlaceholder}
                    placeholder={L.addTodoPlaceholder}
                    value={draft}
                    maxLength={200}
                    disabled={adding}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                  {draft.trim().length > 0 && (
                    <button type="submit" className="todo-quick-add-submit" disabled={adding}>
                      Add
                    </button>
                  )}
                </form>
              )}
              <div className="sidebar-search-wrap">
                <Search size={16} className="sidebar-search-icon" />
                <input
                  ref={listNavigation.searchInputRef}
                  className="sidebar-search"
                  placeholder={`Search ${L.todos.toLowerCase()}...`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="sidebar-search-clear"
                    aria-label="Clear search"
                    onClick={() => setQuery("")}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
            </div>

            <div className="todo-filter">
              <div className="todo-views" role="group" aria-label={`${L.todos} views`}>
                {TODO_VIEWS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={view === key}
                    className={`todo-view-pill${view === key ? " active" : ""}`}
                    onClick={() => setView(key)}
                  >
                    {VIEW_LABELS[key]}
                    {key !== "completed" && counts[key] > 0 && (
                      <span className="segmented-count">{counts[key]}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>

            <div
              className="resource-list-scroll"
              onScroll={swipedTodoId ? () => setSwipedTodoId(null) : undefined}
            >
              {rows.length === 0 ? (
                <div className="sidebar-empty">
                  <div className="sidebar-empty-title">{query ? "No matches" : L.noTodos}</div>
                  <div className="sidebar-empty-sub">
                    {query ? `No ${L.todos.toLowerCase()} match “${query}”` : EMPTY_SUB[view]}
                  </div>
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
                    const owner = todo.owner;
                    return (
                      <li
                        key={todo.id}
                        id={listNavigation.rowId(todo.id)}
                        ref={(element) => listNavigation.setRowElement(todo.id, element)}
                      >
                        <SwipeToDelete
                          open={swipedTodoId === todo.id}
                          label={todo.title}
                          onOpenChange={(open) => setSwipedTodoId(open ? todo.id : null)}
                          onDelete={() => {
                            setDeleteError(null);
                            setConfirmDelete(todo);
                          }}
                        >
                          <TodoRow
                            onSelect={() => listNavigation.selectItem(todo.id)}
                            todo={todo}
                            today={today}
                            active={todo.id === selectedId}
                            {...(owner ? { ownerName: ownerName(owner) } : {})}
                            waiting={todo.work === "waiting"}
                            onToggleComplete={() => void update(todo.id, { completed: !todo.completed })}
                            onToggleImportant={() =>
                              void update(todo.id, {
                                importance: todo.importance === "high" ? "normal" : "high",
                              })
                            }
                          />
                        </SwipeToDelete>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        }
        detail={
          selected ? (
            <TodoDetail
              key={selected.id}
              todo={selected}
              today={today}
              threadTitles={threadTitles}
              awaitingThreadIds={awaitingThreadIds}
              {...(threadActivity ? { threadActivity } : {})}
              agents={agents}
              automationsEnabled={automationsEnabled}
              onUpdate={(patch) => update(selected.id, patch)}
              {...(loadTodo ? { loadTodo } : {})}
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
              onOpenThread={onOpenThread}
            />
          ) : (
            <div className="module-detail-empty">
              <ListTodo size={40} strokeWidth={1} />
              <p>Select a {L.todo.toLowerCase()} to see its details, or add a new one.</p>
            </div>
          )
        }
      />

      {confirmDelete && (
        <ConfirmationDialog
          title={`Delete ${L.todo.toLowerCase()}?`}
          message={`Delete “${confirmDelete.title}”? This can’t be undone.`}
          confirmLabel="Delete"
          destructive
          busy={deleting}
          error={deleteError}
          onCancel={() => {
            setConfirmDelete(null);
            setDeleteError(null);
          }}
          onConfirm={() => void confirmSwipeDelete()}
        />
      )}
    </>
  );
}

function TodoRow({
  todo,
  today,
  active,
  ownerName,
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
        data-swipe-row-select
        onClick={onSelect}
      >
        <span className="resource-row-name todo-row-title">
          {todo.unread && <span className="todo-unread-dot" role="img" aria-label={L.todoUnread} />}
          {todo.title}
        </span>
        {hasMeta && (
          <span className="todo-row-meta">
            {ownerName && (
              <span className="todo-owner" title={`${L.todoAssignedTo} ${ownerName}`}>
                <Bot size={11} aria-hidden="true" />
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
