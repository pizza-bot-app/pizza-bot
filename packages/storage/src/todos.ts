/** Durable Todos and their thread links, in the shared app.sqlite handle. */
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { TODO_GRAPH_OWNER_PREFIX, TODO_HISTORY_WINDOW, TODO_THREADS_MAX } from "@pizza-bot/core";
import type {
  Todo,
  TodoAccess,
  TodoCreateInput,
  TodoEvent,
  TodoImportance,
  TodoPatch,
  TodoStep,
  TodoStepInput,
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
  session: number | null;
}

export type NewTodoEvent = Omit<TodoEvent, "id" | "at" | "session">;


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
        reason    TEXT,
        session   INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_todo_events_todo
        ON todo_events (todo_id, at);
    `);
    const eventColumns = this.db.prepare<[], { name: string }>("PRAGMA table_info(todo_events)").all();
    if (!eventColumns.some((column) => column.name === "session")) {
      // One transaction: the column's presence is what says the backfill ran.
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE todo_events ADD COLUMN session INTEGER");
        this.db.exec(`
          UPDATE todo_events SET session = numbered.n FROM (
            SELECT rowid AS r, ROW_NUMBER() OVER (PARTITION BY todo_id, thread_id ORDER BY rowid) - 1 AS n
            FROM todo_events WHERE kind = 'check-in' AND thread_id IS NOT NULL
          ) AS numbered WHERE todo_events.rowid = numbered.r
        `);
      })();
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_todo_events_thread ON todo_events (thread_id, kind)");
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
    const events = this.eventsByTodo();
    return rows.map((row) => toTodo(row, links.get(row.todo_id) ?? [], events.get(row.todo_id) ?? { events: [], more: false }));
  }

  get(id: string): StoredTodo | undefined {
    const row = this.db
      .prepare<[string], TodoRow>("SELECT * FROM todos WHERE todo_id = ?")
      .get(id);
    return row ? toTodo(row, this.threadIdsOf(id), this.eventsOf(id)) : undefined;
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
      owner: ownerColumn(current),
      background_thread_id: current.backgroundThreadId ?? null,
      snoozed_until: current.snoozedUntil ?? null,
      unread: current.unread ? 1 : 0,
      created_at: current.createdAt,
      updated_at: now,
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE todos SET title = @title, notes = @notes, due_date = @due_date,
             importance = @importance, steps_json = @steps_json, completed = @completed,
             completed_at = @completed_at, updated_at = @updated_at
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
    if (ownerColumn(current) === owner) return current;
    const now = this.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE todos SET owner = ?, background_thread_id = NULL, snoozed_until = NULL, updated_at = ? WHERE todo_id = ?",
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
    if (!this.get(id)) return undefined;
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

  /** Ends a snooze that came due; the check-in it starts is the record. */
  endSnooze(id: string): void {
    this.db.prepare("UPDATE todos SET snoozed_until = NULL WHERE todo_id = ?").run(id);
    this.emit();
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
    const unlinked = this.db.prepare("DELETE FROM todo_threads WHERE thread_id = ?").run(threadId).changes;
    const unreferenced = this.db
      .prepare("UPDATE todo_events SET thread_id = NULL WHERE thread_id = ?")
      .run(threadId).changes;
    if (unlinked + unreferenced > 0) this.emit();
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
    const session =
      event.kind === "check-in" && event.threadId
        ? this.db
            .prepare<[string], { n: number }>(
              "SELECT COUNT(*) AS n FROM todo_events WHERE thread_id = ? AND kind = 'check-in'",
            )
            .get(event.threadId)!.n
        : undefined;
    const created: TodoEvent = { id: randomUUID(), at: now, ...event, ...(session !== undefined ? { session } : {}) };
    this.db
      .prepare(
        `INSERT INTO todo_events (event_id, todo_id, at, kind, actor, agent_id, note, thread_id, reason, session)
         VALUES (@event_id, @todo_id, @at, @kind, @actor, @agent_id, @note, @thread_id, @reason, @session)`,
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
        session: created.session ?? null,
      });
    return created;
  }

  /** Up to `limit` events older than `beforeEventId`, oldest first, and whether more precede them. */
  historyBefore(id: string, beforeEventId: string, limit: number): { events: TodoEvent[]; more: boolean } | undefined {
    const anchor = this.db
      .prepare<[string, string], { rowid: number }>("SELECT rowid FROM todo_events WHERE todo_id = ? AND event_id = ?")
      .get(id, beforeEventId);
    if (!anchor) return undefined;
    const rows = this.db
      .prepare<[string, number, number], EventRow>(
        "SELECT * FROM todo_events WHERE todo_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?",
      )
      .all(id, anchor.rowid, limit + 1);
    return { events: rows.slice(0, limit).reverse().map(toEvent), more: rows.length > limit };
  }

  /** Agent-acted assignments since the user last assigned the Todo, oldest first, read past the history window. */
  handoffsSinceUserAssigned(id: string): TodoEvent[] {
    return this.db
      .prepare<[string, string], EventRow>(
        `SELECT * FROM todo_events WHERE todo_id = ? AND kind = 'assigned' AND actor != 'user'
           AND rowid > COALESCE((SELECT MAX(rowid) FROM todo_events WHERE todo_id = ? AND kind = 'assigned' AND actor = 'user'), 0)
         ORDER BY rowid`,
      )
      .all(id, id)
      .map(toEvent);
  }

  private eventsOf(id: string): { events: TodoEvent[]; more: boolean } {
    const rows = this.db
      .prepare<[string, number], EventRow>("SELECT * FROM todo_events WHERE todo_id = ? ORDER BY rowid DESC LIMIT ?")
      .all(id, TODO_HISTORY_WINDOW + 1);
    return { events: rows.slice(0, TODO_HISTORY_WINDOW).reverse().map(toEvent), more: rows.length > TODO_HISTORY_WINDOW };
  }

  private eventsByTodo(): Map<string, { events: TodoEvent[]; more: boolean }> {
    const events = new Map<string, { events: TodoEvent[]; more: boolean }>();
    const rows = this.db
      .prepare<[number], EventRow & { rn: number }>(
        `SELECT * FROM (
           SELECT *, rowid AS seq, ROW_NUMBER() OVER (PARTITION BY todo_id ORDER BY rowid DESC) AS rn FROM todo_events
         ) WHERE rn <= ? ORDER BY seq`,
      )
      .all(TODO_HISTORY_WINDOW + 1);
    for (const row of rows) {
      const entry = events.get(row.todo_id) ?? { events: [], more: false };
      events.set(row.todo_id, entry);
      // The extra row only says older events exist; it is the oldest one fetched.
      if (row.rn > TODO_HISTORY_WINDOW) entry.more = true;
      else entry.events.push(toEvent(row));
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
    ...(typeof row.session === "number" ? { session: row.session } : {}),
  };
}

/** Graph owners share the `owner` column as `graph:<id>`. */
function ownerColumn(todo: StoredTodo): string | null {
  if (todo.ownerGraph) return `${TODO_GRAPH_OWNER_PREFIX}${todo.ownerGraph}`;
  return todo.owner ?? null;
}

function toTodo(row: TodoRow, threadIds: string[], { events: history, more }: { events: TodoEvent[]; more: boolean }): StoredTodo {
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
    ...(row.owner && row.owner.startsWith(TODO_GRAPH_OWNER_PREFIX)
      ? { ownerGraph: row.owner.slice(TODO_GRAPH_OWNER_PREFIX.length) }
      : row.owner
        ? { owner: row.owner }
        : {}),
    ...(row.background_thread_id ? { backgroundThreadId: row.background_thread_id } : {}),
    ...(row.snoozed_until ? { snoozedUntil: row.snoozed_until } : {}),
    ...(row.unread === 1 ? { unread: true } : {}),
    history,
    ...(more ? { earlierHistory: true as const } : {}),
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
