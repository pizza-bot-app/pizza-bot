/** Durable thread metadata; message content remains in the checkpointer. */
import Database from "better-sqlite3";
import type { GraphSpec } from "@pizza-bot/core";

export type ThreadSource = "user" | "trigger" | "fork";

export interface ThreadRecord {
  threadId: string;
  title: string;
  source: ThreadSource;
  folderId?: string;
  pinned: boolean;
  /** Indicates completed activity that the user has not viewed. */
  unread: boolean;
  /** Indicates a durable HITL pause that requires a user decision. */
  awaitingAction: boolean;
  /** While in the future, the user has deferred the pause; cleared once the thread stops awaiting. */
  snoozedUntil?: string;
  createdAt: string;
  /** Most recent message or run activity; metadata-only edits do not change it. */
  lastActivityAt: string;
  parentThreadId?: string;
  parentCheckpointId?: string;
  /** Model selected for this conversation; set on its first model turn. */
  modelId?: string;
  /** Set at creation for a graph run; the thread's checkpoints belong to that graph. */
  graphId?: string;
  /** Set at creation when the thread talks to an agent instead of the assistant; never changes. */
  agentId?: string;
  /** The agent's pinned home thread; each agent has at most one. */
  agentHome?: boolean;
  /** A Todo owner's check-in thread: hidden from the Inbox unless it awaits the user. */
  background?: boolean;
  todoId?: string;
  lastMessage?: string;
  lastMessageRole?: string;
}

interface ThreadRow {
  thread_id: string;
  title: string;
  folder_id: string | null;
  parent_thread_id: string | null;
  parent_checkpoint_id: string | null;
  source: string;
  pinned: number;
  unread: number;
  awaiting_action: number;
  snoozed_until: string | null;
  model_id: string | null;
  graph_id: string | null;
  agent_id: string | null;
  agent_home: number;
  background: number;
  todo_id: string | null;
  created_at: string;
  last_activity_at: string;
  last_message: string | null;
  last_message_role: string | null;
}

export interface NewThreadInput {
  threadId: string;
  title?: string;
  source?: ThreadSource;
  folderId?: string;
  pinned?: boolean;
  parentThreadId?: string;
  parentCheckpointId?: string;
  modelId?: string;
  graphId?: string;
  agentId?: string;
  agentHome?: boolean;
  background?: boolean;
  todoId?: string;
  createdAt?: string;
}

export type ThreadPatch = Partial<
  Pick<
    ThreadRecord,
    | "title"
    | "source"
    | "pinned"
    | "unread"
    | "awaitingAction"
    | "parentThreadId"
    | "parentCheckpointId"
    | "modelId"
    | "lastMessage"
    | "lastMessageRole"
  >
> & {
  folderId?: string | null;
  snoozedUntil?: string | null;
};

export class ThreadStore {
  private readonly db: Database.Database;
  private readonly listeners = new Set<(change: ThreadChange) => void>();

  constructor(db: Database.Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        thread_id            TEXT PRIMARY KEY,
        title                TEXT NOT NULL,
        folder_id            TEXT,
        parent_thread_id     TEXT,
        parent_checkpoint_id TEXT,
        source               TEXT NOT NULL DEFAULT 'user',
        pinned               INTEGER NOT NULL DEFAULT 0,
        unread               INTEGER NOT NULL DEFAULT 0,
        awaiting_action      INTEGER NOT NULL DEFAULT 0,
        model_id             TEXT,
        created_at           TEXT NOT NULL,
        last_activity_at     TEXT NOT NULL,
        last_message         TEXT,
        last_message_role    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_threads_activity
        ON threads (pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_source  ON threads (source);
    `);
    const columns = this.db
      .prepare<[], { name: string }>("PRAGMA table_info(threads)")
      .all();
    if (!columns.some((column) => column.name === "folder_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN folder_id TEXT");
    }
    if (!columns.some((column) => column.name === "graph_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN graph_id TEXT");
    }
    if (!columns.some((column) => column.name === "agent_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN agent_id TEXT");
    }
    if (!columns.some((column) => column.name === "agent_home")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN agent_home INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((column) => column.name === "background")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN background INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((column) => column.name === "todo_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN todo_id TEXT");
    }
    if (!columns.some((column) => column.name === "snoozed_until")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN snoozed_until TEXT");
    }
    if (!columns.some((column) => column.name === "graph_spec")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN graph_spec TEXT");
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_agent_home ON threads (agent_id) WHERE agent_home = 1",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_threads_folder ON threads (folder_id)");
  }

  /** The shared database handle is owned by `openAppDatabase`. */
  close(): void {}

  create(input: NewThreadInput): ThreadRecord {
    const now = input.createdAt ?? new Date().toISOString();
    const rec: ThreadRecord = {
      threadId: input.threadId,
      title: input.title ?? "New conversation",
      source: input.source ?? "user",
      ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
      pinned: input.pinned ?? false,
      unread: false,
      awaitingAction: false,
      createdAt: now,
      lastActivityAt: now,
      ...(input.parentThreadId !== undefined ? { parentThreadId: input.parentThreadId } : {}),
      ...(input.parentCheckpointId !== undefined
        ? { parentCheckpointId: input.parentCheckpointId }
        : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.graphId !== undefined ? { graphId: input.graphId } : {}),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.agentId !== undefined && input.agentHome ? { agentHome: true } : {}),
      ...(input.background ? { background: true } : {}),
      ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
    };
    this.db
      .prepare(
        `INSERT INTO threads
           (thread_id, title, folder_id, parent_thread_id, parent_checkpoint_id, source, pinned, unread,
            awaiting_action, model_id, graph_id, agent_id, agent_home, background, todo_id, created_at,
            last_activity_at, last_message, last_message_role)
         VALUES
           (@thread_id, @title, @folder_id, @parent_thread_id, @parent_checkpoint_id, @source, @pinned, @unread,
            @awaiting_action, @model_id, @graph_id, @agent_id, @agent_home, @background, @todo_id, @created_at,
            @last_activity_at, @last_message, @last_message_role)`,
      )
      .run(toRow(rec));
    this.emit({ type: "upsert", threadId: rec.threadId });
    return rec;
  }

  /** Streaming can begin before an explicit create, so callers may ensure lazily. */
  ensure(input: NewThreadInput): ThreadRecord {
    return this.get(input.threadId) ?? this.create(input);
  }

  /** The Inbox: background threads appear only while they await the user. */
  list(limit = 200): ThreadRecord[] {
    const rows = this.db
      .prepare<[number], ThreadRow>(
        `SELECT * FROM threads WHERE background = 0 OR awaiting_action = 1
         ORDER BY pinned DESC, last_activity_at DESC LIMIT ?`,
      )
      .all(limit);
    return rows.map(toThread);
  }

  backgroundIds(): string[] {
    return this.db
      .prepare<[], { thread_id: string }>("SELECT thread_id FROM threads WHERE background = 1")
      .all()
      .map((row) => row.thread_id);
  }

  listByGraph(graphId: string): ThreadRecord[] {
    const rows = this.db
      .prepare<[string], ThreadRow>("SELECT * FROM threads WHERE graph_id = ? ORDER BY last_activity_at DESC")
      .all(graphId);
    return rows.map(toThread);
  }

  /** The spec pinned to a graph run; kept off `ThreadRecord`, which clients poll in lists. */
  graphSpec(threadId: string): GraphSpec | undefined {
    const row = this.db
      .prepare<[string], { graph_spec: string | null }>("SELECT graph_spec FROM threads WHERE thread_id = ?")
      .get(threadId);
    return row?.graph_spec ? (JSON.parse(row.graph_spec) as GraphSpec) : undefined;
  }

  /** Only the first pin counts: the run's checkpoints belong to that spec. */
  pinGraphSpec(threadId: string, spec: GraphSpec): void {
    this.db
      .prepare("UPDATE threads SET graph_spec = ? WHERE thread_id = ? AND graph_spec IS NULL")
      .run(JSON.stringify(spec), threadId);
  }

  listByTodo(todoId: string): ThreadRecord[] {
    const rows = this.db
      .prepare<[string], ThreadRow>(
        "SELECT * FROM threads WHERE todo_id = ? AND background = 1 ORDER BY created_at DESC, rowid DESC",
      )
      .all(todoId);
    return rows.map(toThread);
  }

  agentHome(agentId: string): ThreadRecord | undefined {
    const row = this.db
      .prepare<[string], ThreadRow>("SELECT * FROM threads WHERE agent_id = ? AND agent_home = 1")
      .get(agentId);
    return row ? toThread(row) : undefined;
  }

  get(threadId: string): ThreadRecord | undefined {
    const row = this.db
      .prepare<[string], ThreadRow>("SELECT * FROM threads WHERE thread_id = ?")
      .get(threadId);
    return row ? toThread(row) : undefined;
  }

  update(threadId: string, patch: ThreadPatch): ThreadRecord | undefined {
    const current = this.get(threadId);
    if (!current) return undefined;
    const { folderId, snoozedUntil, ...rest } = patch;
    const merged: ThreadRecord = {
      ...current,
      ...rest,
      threadId,
      createdAt: current.createdAt,
      lastActivityAt: current.lastActivityAt,
      ...(folderId ? { folderId } : {}),
    };
    if ("folderId" in patch && folderId === null) delete merged.folderId;
    if (snoozedUntil) merged.snoozedUntil = snoozedUntil;
    else if ("snoozedUntil" in patch) delete merged.snoozedUntil;
    if (!merged.awaitingAction) delete merged.snoozedUntil;
    this.db
      .prepare(
        `UPDATE threads SET
           title = @title, folder_id = @folder_id, parent_thread_id = @parent_thread_id,
           parent_checkpoint_id = @parent_checkpoint_id, source = @source,
           pinned = @pinned, unread = @unread, awaiting_action = @awaiting_action,
           snoozed_until = @snoozed_until, model_id = @model_id,
           last_message = @last_message, last_message_role = @last_message_role
         WHERE thread_id = @thread_id`,
      )
      .run(toRow(merged));
    this.emit({ type: "upsert", threadId });
    return merged;
  }

  touch(threadId: string): void {
    const info = this.db
      .prepare("UPDATE threads SET last_activity_at = ? WHERE thread_id = ?")
      .run(new Date().toISOString(), threadId);
    if (info.changes > 0) this.emit({ type: "upsert", threadId });
  }

  delete(threadId: string): boolean {
    const info = this.db.prepare("DELETE FROM threads WHERE thread_id = ?").run(threadId);
    const deleted = info.changes > 0;
    if (deleted) this.emit({ type: "delete", threadId });
    return deleted;
  }

  subscribe(listener: (change: ThreadChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: ThreadChange): void {
    for (const listener of this.listeners) listener(change);
  }
}

export interface ThreadChange {
  type: "upsert" | "delete";
  threadId: string;
}

function toThread(row: ThreadRow): ThreadRecord {
  const rec: ThreadRecord = {
    threadId: row.thread_id,
    title: row.title,
    source: row.source as ThreadSource,
    pinned: row.pinned === 1,
    unread: row.unread === 1,
    awaitingAction: row.awaiting_action === 1,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
  };
  if (row.folder_id !== null) rec.folderId = row.folder_id;
  if (row.snoozed_until !== null) rec.snoozedUntil = row.snoozed_until;
  if (row.parent_thread_id !== null) rec.parentThreadId = row.parent_thread_id;
  if (row.parent_checkpoint_id !== null) rec.parentCheckpointId = row.parent_checkpoint_id;
  if (row.model_id !== null) rec.modelId = row.model_id;
  if (row.graph_id !== null) rec.graphId = row.graph_id;
  if (row.agent_id !== null) rec.agentId = row.agent_id;
  if (row.agent_home === 1) rec.agentHome = true;
  if (row.background === 1) rec.background = true;
  if (row.todo_id !== null) rec.todoId = row.todo_id;
  if (row.last_message !== null) rec.lastMessage = row.last_message;
  if (row.last_message_role !== null) rec.lastMessageRole = row.last_message_role;
  return rec;
}

function toRow(rec: ThreadRecord): ThreadRow {
  return {
    thread_id: rec.threadId,
    title: rec.title,
    folder_id: rec.folderId ?? null,
    parent_thread_id: rec.parentThreadId ?? null,
    parent_checkpoint_id: rec.parentCheckpointId ?? null,
    source: rec.source,
    pinned: rec.pinned ? 1 : 0,
    unread: rec.unread ? 1 : 0,
    awaiting_action: rec.awaitingAction ? 1 : 0,
    snoozed_until: rec.snoozedUntil ?? null,
    model_id: rec.modelId ?? null,
    graph_id: rec.graphId ?? null,
    agent_id: rec.agentId ?? null,
    agent_home: rec.agentHome ? 1 : 0,
    background: rec.background ? 1 : 0,
    todo_id: rec.todoId ?? null,
    created_at: rec.createdAt,
    last_activity_at: rec.lastActivityAt,
    last_message: rec.lastMessage ?? null,
    last_message_role: rec.lastMessageRole ?? null,
  };
}
