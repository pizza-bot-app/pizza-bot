/** Pure Todo types and wire schemas: the user's to-do list, linked to inbox threads. */
import { z } from "zod";

export type TodoImportance = "normal" | "high";

export interface TodoStep {
  id: string;
  title: string;
  completed: boolean;
}

export type TodoEventKind =
  | "assigned"
  | "unassigned"
  | "check-in"
  | "progress"
  | "completed"
  | "reopened"
  | "notified"
  | "asked"
  | "approval"
  | "answered"
  | "failed"
  | "interrupted"
  | "snoozed"
  | "comment";

export type TodoCheckInReason = "cron" | TodoWakeReason;
/** What starts a Todo check-in outside its schedule. */
export type TodoWakeReason = "handoff" | "comment" | "assigned" | "follow-up" | "reopened";

/** One timeline entry. `actor` is "user" or the acting agent's id; an agent-acted `assigned` is a handoff. */
export interface TodoEvent {
  id: string;
  at: string;
  kind: TodoEventKind;
  actor: "user" | string;
  /** For `assigned`: the new owner. */
  agentId?: string;
  note?: string;
  threadId?: string;
  reason?: TodoCheckInReason;
  /** On a check-in, how many check-ins its work thread had before it; counted past the history window. */
  session?: number;
}

/**
 * The events the owner has not seen: those after its latest check-in. A check-in that was
 * cut off (an `interrupted` event follows it) saw nothing, so the window reaches past it,
 * but past only one, so a wake that keeps failing to run is not retried forever.
 */
export function eventsSinceLastCheckIn(history: readonly TodoEvent[]): TodoEvent[] {
  let skipped = false;
  let cutOff = false;
  for (let index = history.length - 1; index >= 0; index--) {
    const event = history[index]!;
    if (event.kind === "interrupted") cutOff = true;
    if (event.kind !== "check-in") continue;
    if (cutOff && !skipped) {
      skipped = true;
      cutOff = false;
      continue;
    }
    return history.slice(index + 1);
  }
  return [...history];
}

export interface TodoCheckIn {
  cron: string;
  timezone: string;
  nextRunAt?: string;
}

export type TodoWorkState = "running" | "waiting";

/**
 * Why a Todo is in the Inbox: its owner waits on the user, or it carries unread news (an
 * update or a failed check-in). The Inbox lists a Todo by its id while this is set.
 */
export interface TodoAttention {
  kind: "waiting" | "update" | "failed";
  /** The work thread it concerns, for opening the transcript. */
  threadId?: string;
  /** The timeline event that brought it, when there is one. */
  event?: TodoEvent;
  at: string;
}

export interface Todo {
  id: string;
  title: string;
  notes: string;
  /** A calendar date (`YYYY-MM-DD`) with no zone; "due today" is judged in the viewer's zone. */
  dueDate?: string;
  importance: TodoImportance;
  steps: TodoStep[];
  completed: boolean;
  completedAt?: string;
  /** Threads the Todo was flagged from or linked to, oldest link first. */
  threadIds: string[];
  /** The agent that owns it; absent for the user's own to-do. */
  owner?: string;
  /** The owner's check-in schedule; absent means check-ins only when asked or handed off. */
  checkIn?: TodoCheckIn;
  /** A graph that owns it instead of an agent; each check-in is a run of that graph. */
  ownerGraph?: string;
  /** Where the current owner's check-ins run; listed in the Inbox only while it needs the user. */
  backgroundThreadId?: string;
  /** The owner's latest check-in is still running, or paused waiting on the user. */
  work?: TodoWorkState;
  /** The owner wakes then; scheduled check-ins are skipped until then. */
  snoozedUntil?: string;
  /** The owner sent an update the user has not opened yet. */
  unread?: boolean;
  /** Oldest first: the newest `TODO_HISTORY_WINDOW` events. */
  history: TodoEvent[];
  /** Older events exist; page them with `GET /todos/:id/history?before=<event id>`. */
  earlierHistory?: true;
  /** Set while the Inbox lists this Todo; computed by the server. */
  attention?: TodoAttention;
  createdAt: string;
  updatedAt: string;
}

export const TODO_TITLE_MAX = 200;
export const TODO_HISTORY_WINDOW = 100;
export const TODO_NOTES_MAX = 10_000;
export const TODO_STEPS_MAX = 100;
export const TODO_THREADS_MAX = 50;

const DUE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date in `YYYY-MM-DD` form from 1900 to 2999 (rejects `2026-02-30`). */
export function isTodoDueDate(value: string): boolean {
  if (!DUE_DATE_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  if (year < 1900 || year > 2999) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

const title = z.string().trim().min(1).max(TODO_TITLE_MAX);
const dueDate = z.string().refine(isTodoDueDate, "must be a calendar date (YYYY-MM-DD)");
const importance = z.enum(["normal", "high"]) satisfies z.ZodType<TodoImportance>;
const stepInput = z.object({
  id: z.string().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(TODO_TITLE_MAX),
  completed: z.boolean().optional(),
});
const steps = z.array(stepInput).max(TODO_STEPS_MAX);
const threadId = z.string().min(1).max(200);

export const todoCreateSchema = z.object({
  title,
  notes: z.string().max(TODO_NOTES_MAX).optional(),
  dueDate: dueDate.optional(),
  importance: importance.optional(),
  steps: steps.optional(),
  threadIds: z.array(threadId).max(TODO_THREADS_MAX).optional(),
});

/** `dueDate: null` clears it; `steps` replaces the whole list, keeping ids it repeats. */
export const todoPatchSchema = z.object({
  title: title.optional(),
  notes: z.string().max(TODO_NOTES_MAX).optional(),
  dueDate: dueDate.nullable().optional(),
  importance: importance.optional(),
  completed: z.boolean().optional(),
  steps: steps.optional(),
  /** `false` when the user opens the Todo. */
  unread: z.literal(false).optional(),
});

export const TODO_NOTE_MAX = 2_000;

export const todoCommentSchema = z.object({ text: z.string().trim().min(1).max(TODO_NOTES_MAX) });
/** Agent-to-agent handoffs allowed since the user last assigned the Todo. */
export const TODO_MAX_HANDOFFS = 5;

/** Updates one agent may send the user in a rolling day. */
export const TODO_NOTIFY_LIMIT_PER_DAY = 5;
export const TODO_GRAPH_OWNER_PREFIX = "graph:";

/**
 * The user's assignment edits. `owner` is an agent id, or `graph:<id>` for a graph;
 * `checkIn: null` keeps the owner but stops scheduled check-ins.
 */
export const todoAssignmentSchema = z.object({
  owner: z.string().min(1).max(200).nullable().optional(),
  checkIn: z.string().trim().min(1).max(200).nullable().optional(),
  snoozedUntil: z.iso.datetime({ offset: true }).nullable().optional(),
});

export type TodoAssignment = z.infer<typeof todoAssignmentSchema>;

export type TodoCreateInput = z.infer<typeof todoCreateSchema>;
export type TodoPatch = z.infer<typeof todoPatchSchema>;
export type TodoStepInput = z.infer<typeof stepInput>;

/**
 * What an agent's background check-in may do to the Todo it owns. Every call names
 * the calling thread; the host refuses a thread that is not the Todo's current
 * background thread, so an agent that handed a Todo on can no longer change it.
 */
export interface AmbientTodoAccess {
  todoForThread(threadId: string): Todo | undefined;
  recordProgress(threadId: string, update: { note: string } & Pick<TodoPatch, "completed" | "steps">): Todo;
  /** Posts the update on the Todo and marks it unread. */
  notifyUser(threadId: string, message: string): void;
  /** `toAgentId` may be `graph:<id>`: a graph is a final destination. */
  reassign(threadId: string, toAgentId: string, note: string): Promise<Todo>;
  snooze(threadId: string, until: string, note: string): Todo;
}

/** What an agent may do to the Todos it owns while the user talks to it; the host refuses any other Todo. */
export interface OwnedTodoAccess {
  listOwned(agentId: string, options?: { includeCompleted?: boolean }): Todo[];
  updateOwned(agentId: string, todoId: string, update: { note: string } & Pick<TodoPatch, "completed" | "steps">): Todo;
}

/** The runtime's view of the Todo list; the orchestrator's Todo tools call only this. */
export interface TodoAccess {
  list(options?: { includeCompleted?: boolean }): Todo[];
  get(id: string): Todo | undefined;
  create(input: TodoCreateInput): Todo;
  update(id: string, patch: TodoPatch): Todo | undefined;
  linkThread(id: string, threadId: string): Todo | undefined;
  /** Acts as the user, so it restarts the Todo's handoff limit. */
  assign(id: string, assignment: TodoAssignment): Promise<Todo | undefined>;
}
