/** Runtime-neutral agent inputs, state, dependencies, and handles. */
import type {
  NormalizedMessage,
  InputResponseCommand,
  ResumeCommand,
  RunStatus,
  ThreadStateValues,
} from "./protocol-types.js";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { SkillCatalog } from "./skill.js";
import type { AgentCatalog } from "./agent-definition.js";
import type { AgentAvailability } from "./agent-readiness.js";
import type { ToolCatalog } from "./wildcard.js";
import type { AttachmentResolver } from "./attachment.js";
import type { EvidenceRecorder } from "./evidence.js";
import type { LocalFolder } from "./local-folder.js";
import type { TodoAccess } from "./todo.js";

export interface Logger {
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
  debug(msg: string, ...args: unknown[]): void;
}

export interface RuntimeDeps {
  checkpointer?: unknown;
  store?: unknown;
  /** Executable MCP tools are keyed by their qualified mcp:<server>:<tool> ref. */
  tools?: Record<string, unknown>;
  /**
   * Preserves original server tool names for wildcard expansion and display.
   */
  catalog?: ToolCatalog;
  /** Enabled skills, served read-only beneath `/skills/`. */
  skills?: SkillCatalog;
  /** Skill ids mounted on the orchestrator; agents mount their own. */
  rootSkills?: readonly string[];
  /** Ready agents, each compiled into one subagent behind the `task` tool. */
  agents?: AgentCatalog;
  /** Full readiness projection; non-ready agents are context only, never subagents. */
  agentAvailability?: readonly AgentAvailability[];
  /** Pinned subagent models, keyed by agent id; an agent without one inherits `model`. */
  agentModels?: ReadonlyMap<string, BaseChatModel>;
  /**
   * Routes `/memories/` to a sandboxed shared filesystem backend.
   * Absence means no durable memory directory is available.
   */
  memoriesDir?: string;
  /**
   * Root of per-agent memory; an agent's own `AGENTS.md` lives beneath `<root>/<agent id>/` and is
   * mounted at `/agent-memory/` for that agent alone. Subject to the same `memoryEnabled` gate.
   */
  agentMemoryDir?: string;
  /**
   * Live memory gate checked by every durable backend operation. This can turn
   * access off for already-compiled graphs after the setting changes.
   */
  memoryEnabled?: () => boolean;
  /**
   * Live backend-host folder grants. Every filesystem operation re-reads this
   * list so removing a grant also revokes already-compiled graphs.
   */
  localFolders?: () => readonly LocalFolder[];
  /**
   * Resolves attachment references only at the model boundary so checkpoint
   * state never contains file bytes. Absence disables inlining.
   */
  attachmentResolver?: AttachmentResolver;
  /** The user's Todo list, exposed to the root agent only; absence withholds the Todo tools. */
  todos?: TodoAccess;
  /**
   * Records the tool outputs a grounded agent may cite. Server-owned so the agent
   * cannot forge its own provenance; absence leaves every span uncited.
   */
  evidenceRecorder?: EvidenceRecorder;
  /** Per-run root-agent tool-call limit; -1 disables the limiter. */
  maxToolCalls?: number;
  /** Per-run subagent tool-call limit; -1 disables the limiter. */
  maxSubagentToolCalls?: number;
  model?: BaseChatModel;
  logger?: Logger;
}

export type RunInput =
  | { messages: NormalizedMessage[] }
  | { command: ResumeCommand | InputResponseCommand }
  /**
   * Seeds a graph run's `input` state. With `continueFromCheckpoint`, a thread
   * that already has a checkpoint resumes it and the seed is used only when none exists.
   */
  | { graphInput: Record<string, unknown>; continueFromCheckpoint?: boolean };

export interface RunOptions {
  threadId: string;
  runId?: string;
  signal?: AbortSignal;
  configurable?: Record<string, unknown>;
}

export interface ThreadState {
  threadId: string;
  checkpointId: string;
  checkpointNs?: string;
  checkpointMap?: Record<string, unknown>;
  values: ThreadStateValues;
  next: string[];
  createdAt: string;
  metadata?: Record<string, unknown>;
  parentCheckpoint?: ThreadCheckpoint;
  /**
   * Durable Pregel task metadata. Subagent hydration uses task path/result
   * fields to map a parent `task` tool call to its execution namespace.
   */
  tasks?: ThreadTask[];
  /**
   * Checkpoint-derived HITL state that survives reloads and background runs.
   * Undefined when the runtime cannot expose interrupt tasks.
   */
  awaitingInput?: boolean;
  /** Set by the HTTP state read: whether the server has a run in flight on this thread. */
  running?: boolean;
  /**
   * Opaque pending interrupts used to reconstruct approval cards after reload.
   * Empty or undefined when the thread is not paused.
   */
  interrupts?: Array<{ id: string; value: unknown }>;
}

export interface ThreadCheckpoint {
  threadId: string;
  checkpointNs: string;
  checkpointId?: string;
  checkpointMap?: Record<string, unknown>;
}

export interface ThreadTask {
  id: string;
  name: string;
  path?: unknown[];
  result?: unknown;
  error?: unknown;
  interrupts: Array<{ id: string; value: unknown }>;
  checkpoint?: ThreadCheckpoint;
}

export interface Checkpoint {
  checkpointId: string;
  threadId: string;
}

export interface RunHandle {
  runId: string;
  threadId: string;
  status: RunStatus;
  startedAt: number;
  endedAt?: number;
}

export interface StateHistoryOptions {
  // Scopes history to a subagent subgraph's own checkpoints (its transcript),
  // instead of the root thread's full message list.
  checkpointNs?: string;
  // Paging must reach the checkpointer: bounding the page in the consumer still
  // materializes every row for the thread and namespace.
  limit?: number;
  // Spelled out as an ID because the checkpointer's own `before` is a config
  // object this has to be wrapped into.
  beforeCheckpointId?: string;
}

/**
 * Streaming stays on concrete runtime agents because its event types would
 * introduce a runtime SDK dependency into core.
 */
export interface AgentHandle {
  getState(threadId: string, checkpointId?: string): Promise<ThreadState>;
  getStateHistory(threadId: string, options?: StateHistoryOptions): AsyncIterable<ThreadState>;
  updateState(threadId: string, values: unknown, asNode?: string): Promise<Checkpoint>;
}
