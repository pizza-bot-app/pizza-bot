/** Durable Todos and their thread links, in the shared app.sqlite handle. */
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { TODO_THREADS_MAX } from "@pizza-bot/core";
import type {
  Todo,
  TodoAccess,
  TodoCreateInput,
  TodoEvent,
  TodoImportance,
  TodoPatch,
  TodoStep,
  TodoStepInput,
  TodoWorkThread,
} from "@pizza-bot/core";

interface TodoRow {
  todo_id: string;
  title: string;
  notes: string;
  due_date: string | null;
  importance: string;
  steps_json: string;
  completed: number;
  completed_at: string | null;
  owner: string | null;
  background_thread_id: string | null;
  snoozed_until: string | null;
  unread: number;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  event_id: string;
  todo_id: string;
  at: string;
  kind: string;
  actor: string;
  agent_id: string | null;
  note: string | null;
  thread_id: string | null;
  reason: string | null;
}

export type NewTodoEvent = Omit<TodoEvent, "id" | "at">;


/** The Todo as stored; the host adds `checkIn` from its trigger. */
export type StoredTodo = Omit<Todo, "checkIn" | "work" | "attention">;

/** Inputs are expected to have passed `todoCreateSchema` / `todoPatchSchema`. */
export class TodoStore implements Omit<TodoAccess, "assign"> {
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly db: Database.Database,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS todos (
        todo_id      TEXT PRIMARY KEY,
        title        TEXT NOT NULL,
        notes        TEXT NOT NULL DEFAULT '',
        due_date     TEXT,
        importance   TEXT NOT NULL DEFAULT 'normal',
        steps_json   TEXT NOT NULL DEFAULT '[]',
        completed    INTEGER NOT NULL DEFAULT 0,
        completed_at TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_todos_order
        ON todos (completed, created_at DESC);
      CREATE TABLE IF NOT EXISTS todo_threads (
        todo_id   TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        linked_at TEXT NOT NULL,
        PRIMARY KEY (todo_id, thread_id)
      );
      CREATE INDEX IF NOT EXISTS idx_todo_threads_thread
        ON todo_threads (thread_id);
      CREATE TABLE IF NOT EXISTS todo_events (
        event_id  TEXT PRIMARY KEY,
        todo_id   TEXT NOT NULL,
        at        TEXT NOT NULL,
        kind      TEXT NOT NULL,
        actor     TEXT NOT NULL,
        agent_id  TEXT,
        note      TEXT,
        thread_id TEXT,
        reason    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_todo_events_todo
        ON todo_events (todo_id, at);
    `);
    const columns = this.db.prepare<[], { name: string }>("PRAGMA table_info(todos)").all();
    if (!columns.some((column) => column.name === "owner")) {
      this.db.exec("ALTER TABLE todos ADD COLUMN owner TEXT");
    }
    for (const [name, type] of [
      ["background_thread_id", "TEXT"],
      ["snoozed_until", "TEXT"],
      ["unread", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) {
      if (!columns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE todos ADD COLUMN ${name} ${type}`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_todo_events_actor ON todo_events (kind, actor, at);
    `);
    // Only agents own Todos; an owner naming a graph is returned to the user.
    this.db.exec("UPDATE todos SET owner = NULL, background_thread_id = NULL WHERE owner LIKE 'graph:%'");
  }

  /** Incomplete first, newest first within each group. */
  list(options: { includeCompleted?: boolean } = {}): StoredTodo[] {
    const where = options.includeCompleted === false ? "WHERE completed = 0" : "";
    const rows = this.db
      .prepare<[], TodoRow>(
        `SELECT * FROM todos ${where} ORDER BY completed, created_at DESC, todo_id`,
      )
      .all();
    const links = this.linksByTodo();
    const events = this.recentEventsByTodo();
    const workThreads = this.workThreadsByTodo();
    return rows.map((row) =>
      toTodo(row, links.get(row.todo_id) ?? [], events.get(row.todo_id) ?? [], workThreads.get(row.todo_id) ?? []),
    );
  }

  get(id: string): StoredTodo | undefined {
    const row = this.db
      .prepare<[string], TodoRow>("SELECT * FROM todos WHERE todo_id = ?")
      .get(id);
    return row ? toTodo(row, this.threadIdsOf(id), this.eventsOf(id), this.workThreadsByTodo(id).get(id) ?? []) : undefined;
  }

  /** The Todo whose current owner checks in on this thread. */
  forBackgroundThread(threadId: string): StoredTodo | undefined {
    const row = this.db
      .prepare<[string], { todo_id: string }>("SELECT todo_id FROM todos WHERE background_thread_id = ?")
      .get(threadId);
    return row ? this.get(row.todo_id) : undefined;
  }

  create(input: TodoCreateInput): StoredTodo {
    const now = this.now();
    const id = randomUUID();
    const row: TodoRow = {
      todo_id: id,
      title: input.title,
      notes: input.notes ?? "",
      due_date: input.dueDate ?? null,
      importance: input.importance ?? "normal",
      steps_json: JSON.stringify(normalizeSteps(input.steps ?? [], [])),
      completed: 0,
      completed_at: null,
      owner: null,
      background_thread_id: null,
      snoozed_until: null,
      unread: 0,
      created_at: now,
      updated_at: now,
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO todos (todo_id, title, notes, due_date, importance, steps_json,
             completed, completed_at, created_at, updated_at)
           VALUES (@todo_id, @title, @notes, @due_date, @importance, @steps_json,
             @completed, @completed_at, @created_at, @updated_at)`,
        )
        .run(row);
      for (const threadId of new Set(input.threadIds ?? [])) this.insertLink(id, threadId, now);
    })();
    this.emit();
    return this.get(id)!;
  }

  /** A change to `completed` lands on the timeline as `actor`'s. */
  update(id: string, patch: TodoPatch, actor = "user"): StoredTodo | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const now = this.now();
    const completed = patch.completed ?? current.completed;
    const completedAt = !completed
      ? null
      : current.completed
        ? (current.completedAt ?? now)
        : now;
    const row: TodoRow = {
      todo_id: id,
      title: patch.title ?? current.title,
      notes: patch.notes ?? current.notes,
      due_date: patch.dueDate === undefined ? (current.dueDate ?? null) : patch.dueDate,
      importance: patch.importance ?? current.importance,
      steps_json: JSON.stringify(
        patch.steps ? normalizeSteps(patch.steps, current.steps) : current.steps,
      ),
      completed: completed ? 1 : 0,
      completed_at: completedAt,
      owner: current.owner ?? null,
      background_thread_id: current.backgroundThreadId ?? null,
      snoozed_until: current.snoozedUntil ?? null,
      unread: (patch.unread ?? current.unread) ? 1 : 0,
      created_at: current.createdAt,
      updated_at: now,
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE todos SET title = @title, notes = @notes, due_date = @due_date,
             importance = @importance, steps_json = @steps_json, completed = @completed,
             completed_at = @completed_at, unread = @unread, updated_at = @updated_at
           WHERE todo_id = @todo_id`,
        )
        .run(row);
      if (completed !== current.completed) {
        this.insertEvent(id, { kind: completed ? "completed" : "reopened", actor }, now);
      }
    })();
    this.emit();
    return this.get(id);
  }

  /**
   * Changes the owner and records who did it; a new owner starts without a
   * background thread, since a thread's agent never changes.
   */
  setOwner(
    id: string,
    owner: string | null,
    event: { actor: string; note?: string },
  ): StoredTodo | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    if ((current.owner ?? null) === owner) return current;
    const now = this.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE todos SET owner = ?, background_thread_id = NULL, snoozed_until = NULL, unread = 0, updated_at = ? WHERE todo_id = ?",
        )
        .run(owner, now, id);
      this.insertEvent(
        id,
        owner
          ? { kind: "assigned", actor: event.actor, agentId: owner, ...(event.note ? { note: event.note } : {}) }
          : { kind: "unassigned", actor: event.actor },
        now,
      );
    })();
    this.emit();
    return this.get(id);
  }

  /** Records the snooze on the timeline; `until: null` lifts it. */
  setSnooze(id: string, until: string | null, event: { actor: string; note?: string }): StoredTodo | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    if (until === null && current.snoozedUntil === undefined) return current;
    const now = this.now();
    this.db.transaction(() => {
      this.db.prepare("UPDATE todos SET snoozed_until = ?, updated_at = ? WHERE todo_id = ?").run(until, now, id);
      this.insertEvent(id, {
        kind: "snoozed",
        actor: event.actor,
        note: until ? `until ${until}${event.note ? `: ${event.note}` : ""}` : "snooze lifted",
      }, now);
    })();
    this.emit();
    return this.get(id);
  }

  /** An agent's update the user has not opened yet; opening the Todo clears it. */
  setUnread(id: string, unread: boolean): void {
    this.db.prepare("UPDATE todos SET unread = ? WHERE todo_id = ?").run(unread ? 1 : 0, id);
    this.emit();
  }

  /** Events of `kind` by `actor` at or after `since`, across all Todos. */
  countEvents(kind: TodoEvent["kind"], actor: string, since: string): number {
    return (
      this.db
        .prepare<[string, string, string], { n: number }>(
          "SELECT COUNT(*) AS n FROM todo_events WHERE kind = ? AND actor = ? AND at >= ?",
        )
        .get(kind, actor, since)?.n ?? 0
    );
  }

  setBackgroundThread(id: string, threadId: string): void {
    this.db.prepare("UPDATE todos SET background_thread_id = ? WHERE todo_id = ?").run(threadId, id);
    this.emit();
  }

  appendEvent(id: string, event: NewTodoEvent): TodoEvent | undefined {
    if (!this.get(id)) return undefined;
    const now = this.now();
    const inserted = this.db.transaction(() => {
      const created = this.insertEvent(id, event, now);
      this.touch(id, now);
      return created;
    })();
    this.emit();
    return inserted;
  }

  delete(id: string): boolean {
    const deleted = this.db.transaction(() => {
      this.db.prepare("DELETE FROM todo_threads WHERE todo_id = ?").run(id);
      this.db.prepare("DELETE FROM todo_events WHERE todo_id = ?").run(id);
      return this.db.prepare("DELETE FROM todos WHERE todo_id = ?").run(id).changes > 0;
    })();
    if (deleted) this.emit();
    return deleted;
  }

  /** Refuses (returns the Todo unchanged) once it has `TODO_THREADS_MAX` links. */
  linkThread(id: string, threadId: string): StoredTodo | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    if (current.threadIds.length >= TODO_THREADS_MAX && !current.threadIds.includes(threadId)) return current;
    const now = this.now();
    const inserted = this.db.transaction(() => {
      const changes = this.insertLink(id, threadId, now);
      if (changes > 0) this.touch(id, now);
      return changes > 0;
    })();
    if (inserted) this.emit();
    return this.get(id);
  }

  unlinkThread(id: string, threadId: string): StoredTodo | undefined {
    if (!this.get(id)) return undefined;
    const removed = this.db.transaction(() => {
      const changes = this.db
        .prepare("DELETE FROM todo_threads WHERE todo_id = ? AND thread_id = ?")
        .run(id, threadId).changes;
      if (changes > 0) this.touch(id, this.now());
      return changes > 0;
    })();
    if (removed) this.emit();
    return this.get(id);
  }

  /** Drops a deleted thread from every Todo; the Todos themselves remain. */
  forgetThread(threadId: string): void {
    const changes = this.db.transaction(() => {
      const unlinked = this.db.prepare("DELETE FROM todo_threads WHERE thread_id = ?").run(threadId).changes;
      const unreferenced = this.db
        .prepare("UPDATE todo_events SET thread_id = NULL WHERE thread_id = ?")
        .run(threadId).changes;
      const unowned = this.db
        .prepare("UPDATE todos SET background_thread_id = NULL WHERE background_thread_id = ?")
        .run(threadId).changes;
      return unlinked + unreferenced + unowned;
    })();
    if (changes > 0) this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private insertLink(id: string, threadId: string, now: string): number {
    return this.db
      .prepare(
        "INSERT OR IGNORE INTO todo_threads (todo_id, thread_id, linked_at) VALUES (?, ?, ?)",
      )
      .run(id, threadId, now).changes;
  }

  private insertEvent(id: string, event: NewTodoEvent, now: string): TodoEvent {
    const created: TodoEvent = { id: randomUUID(), at: now, ...event };
    this.db
      .prepare(
        `INSERT INTO todo_events (event_id, todo_id, at, kind, actor, agent_id, note, thread_id, reason)
         VALUES (@event_id, @todo_id, @at, @kind, @actor, @agent_id, @note, @thread_id, @reason)`,
      )
      .run({
        event_id: created.id,
        todo_id: id,
        at: created.at,
        kind: created.kind,
        actor: created.actor,
        agent_id: created.agentId ?? null,
        note: created.note ?? null,
        thread_id: created.threadId ?? null,
        reason: created.reason ?? null,
      });
    return created;
  }

  private eventsOf(id: string): TodoEvent[] {
    return this.db
      .prepare<[string], EventRow>("SELECT * FROM todo_events WHERE todo_id = ? ORDER BY rowid")
      .all(id)
      .map(toEvent);
  }

  private workThreadsByTodo(id?: string): Map<string, TodoWorkThread[]> {
    const threads = new Map<string, TodoWorkThread[]>();
    const rows = this.db
      .prepare<string[], { todo_id: string; thread_id: string; actor: string }>(
        `SELECT todo_id, thread_id, actor, MIN(rowid) AS first FROM todo_events
         WHERE kind = 'check-in' AND thread_id IS NOT NULL ${id === undefined ? "" : "AND todo_id = ?"}
         GROUP BY todo_id, thread_id ORDER BY first`,
      )
      .all(...(id === undefined ? [] : [id]));
    for (const row of rows) {
      const entry = { threadId: row.thread_id, agentId: row.actor };
      const list = threads.get(row.todo_id);
      if (list) list.push(entry);
      else threads.set(row.todo_id, [entry]);
    }
    return threads;
  }

  /**
   * Each Todo's events from its second-latest check-in on, at most the newest `LIST_EVENTS`, so a
   * list stays bounded as history grows. Its latest two check-ins, which wakes measure from, and
   * its latest update or failure, which the Inbox previews however long it sits unread, always stay.
   */
  private recentEventsByTodo(): Map<string, TodoEvent[]> {
    const events = new Map<string, TodoEvent[]>();
    const rows = this.db
      .prepare<[number], EventRow>(
        `WITH ranked AS (
           SELECT todo_id, rowid AS rid, ROW_NUMBER() OVER (PARTITION BY todo_id ORDER BY rowid DESC) AS n
           FROM todo_events WHERE kind = 'check-in'
         ),
         news AS (
           SELECT todo_id, MAX(rowid) AS rid FROM todo_events WHERE kind IN ('notified', 'failed') GROUP BY todo_id
         ),
         newest AS (
           SELECT rowid AS rid, ROW_NUMBER() OVER (PARTITION BY todo_id ORDER BY rowid DESC) AS n FROM todo_events
         )
         SELECT e.* FROM todo_events e
         JOIN newest ON newest.rid = e.rowid
         LEFT JOIN ranked r ON r.todo_id = e.todo_id AND r.n = 2
         LEFT JOIN news ON news.todo_id = e.todo_id
         WHERE (e.rowid >= COALESCE(r.rid, 0) AND newest.n <= ?)
           OR e.rowid = news.rid
           OR e.rowid IN (SELECT rid FROM ranked WHERE ranked.todo_id = e.todo_id AND ranked.n <= 2)
         ORDER BY e.rowid`,
      )
      .all(LIST_EVENTS);
    for (const row of rows) {
      const list = events.get(row.todo_id);
      if (list) list.push(toEvent(row));
      else events.set(row.todo_id, [toEvent(row)]);
    }
    return events;
  }

  private touch(id: string, now: string): void {
    this.db.prepare("UPDATE todos SET updated_at = ? WHERE todo_id = ?").run(now, id);
  }

  private threadIdsOf(id: string): string[] {
    return this.db
      .prepare<[string], { thread_id: string }>(
        "SELECT thread_id FROM todo_threads WHERE todo_id = ? ORDER BY linked_at, rowid",
      )
      .all(id)
      .map((row) => row.thread_id);
  }

  private linksByTodo(): Map<string, string[]> {
    const links = new Map<string, string[]>();
    const rows = this.db
      .prepare<[], { todo_id: string; thread_id: string }>(
        "SELECT todo_id, thread_id FROM todo_threads ORDER BY linked_at, rowid",
      )
      .all();
    for (const row of rows) {
      const list = links.get(row.todo_id);
      if (list) list.push(row.thread_id);
      else links.set(row.todo_id, [row.thread_id]);
    }
    return links;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Repeated ids keep their identity; unknown or missing ids get a fresh one. */
function normalizeSteps(input: readonly TodoStepInput[], current: readonly TodoStep[]): TodoStep[] {
  const known = new Set(current.map((step) => step.id));
  const used = new Set<string>();
  return input.map((step) => {
    const id = step.id && known.has(step.id) && !used.has(step.id) ? step.id : randomUUID();
    used.add(id);
    return { id, title: step.title, completed: step.completed ?? false };
  });
}

function toEvent(row: EventRow): TodoEvent {
  return {
    id: row.event_id,
    at: row.at,
    kind: row.kind as TodoEvent["kind"],
    actor: row.actor,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.note ? { note: row.note } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    ...(row.reason ? { reason: row.reason as NonNullable<TodoEvent["reason"]> } : {}),
  };
}

const LIST_EVENTS = 100;

function toTodo(row: TodoRow, threadIds: string[], history: TodoEvent[], workThreads: TodoWorkThread[]): StoredTodo {
  return {
    id: row.todo_id,
    title: row.title,
    notes: row.notes,
    ...(row.due_date ? { dueDate: row.due_date } : {}),
    importance: row.importance === "high" ? "high" : ("normal" satisfies TodoImportance),
    steps: parseSteps(row.steps_json),
    completed: row.completed === 1,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    threadIds,
    ...(row.owner ? { owner: row.owner } : {}),
    ...(row.background_thread_id ? { backgroundThreadId: row.background_thread_id } : {}),
    ...(row.snoozed_until ? { snoozedUntil: row.snoozed_until } : {}),
    ...(row.unread === 1 ? { unread: true } : {}),
    history,
    workThreads,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseSteps(json: string): TodoStep[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((step): TodoStep[] => {
      if (!step || typeof step !== "object") return [];
      const { id, title, completed } = step as Record<string, unknown>;
      return typeof id === "string" && typeof title === "string"
        ? [{ id, title, completed: completed === true }]
        : [];
    });
  } catch {
    return [];
  }
}
