/** State reads and run streaming shared by every compiled graph a thread can run. */
import type { StateSnapshot } from "@langchain/langgraph";
import { END } from "@langchain/langgraph";
import type {
  AgentHandle,
  Checkpoint,
  GraphHumanRequest,
  RunInput,
  RunOptions,
  StateHistoryOptions,
  ThreadCheckpoint,
  ThreadState,
  ThreadStateValues,
  ThreadTask,
} from "@pizza-bot/core";
import { resolvePickedAnswers } from "./ask-user.js";
import { toLangGraphInput } from "./run-input.js";
import { streamRunChunks, type StreamRunChunk } from "./stream-run.js";

export interface CompiledGraph {
  invoke(input: unknown, config?: unknown): Promise<unknown>;
  stream(
    input: unknown,
    config: Record<string, unknown>,
  ): Promise<AsyncIterable<unknown>>;
  getState(config: Record<string, unknown>): Promise<StateSnapshot>;
  getStateHistory(
    config: Record<string, unknown>,
    options?: { limit?: number; before?: { configurable?: { checkpoint_id?: string } } },
  ): AsyncIterable<StateSnapshot>;
  updateState(
    config: Record<string, unknown>,
    values: unknown,
    asNode?: string,
  ): Promise<{ configurable?: { checkpoint_id?: string } }>;
  getGraphAsync(): Promise<{ edges: Array<{ source: string; target: string; conditional?: boolean }> }>;
}

type RuntimeTask = StateSnapshot["tasks"][number];

type InterruptedTask<I> = { result?: unknown; interrupts?: ReadonlyArray<I> };

// A task that finished after being resumed keeps its old interrupt in the snapshot
// while a parallel task in the same step is still paused; only unfinished tasks wait.
function pendingInterrupts<I>(task: InterruptedTask<I>): ReadonlyArray<I> {
  return task.result === undefined ? (task.interrupts ?? []) : [];
}

/**
 * Detect HITL from checkpoint task interrupts. `next` also covers non-HITL
 * pauses, while task interrupts remain authoritative across reloads.
 */
function snapshotAwaitingInput(snap: {
  tasks?: ReadonlyArray<InterruptedTask<unknown>>;
}): boolean {
  return (snap.tasks ?? []).some((t) => pendingInterrupts(t).length > 0);
}

/** Preserve durable HITL payloads so the SDK can rebuild approval state. */
function snapshotInterrupts(snap: {
  tasks?: ReadonlyArray<InterruptedTask<{ id?: unknown; value?: unknown }>>;
}): Array<{ id: string; value: unknown }> {
  const out: Array<{ id: string; value: unknown }> = [];
  for (const task of snap.tasks ?? []) {
    for (const it of pendingInterrupts(task)) {
      if (typeof it?.id === "string") out.push({ id: it.id, value: it.value });
    }
  }
  return out;
}

function checkpointFromConfig(config: unknown): ThreadCheckpoint | undefined {
  if (config == null || typeof config !== "object") return undefined;
  const configurable = (config as {
    configurable?: {
      thread_id?: unknown;
      checkpoint_id?: unknown;
      checkpoint_ns?: unknown;
      checkpoint_map?: unknown;
    };
  }).configurable;
  if (configurable == null || typeof configurable !== "object") return undefined;
  const threadId = configurable.thread_id;
  if (typeof threadId !== "string") return undefined;
  const checkpointId = configurable.checkpoint_id;
  const checkpointNs = configurable.checkpoint_ns;
  const checkpointMap = configurable.checkpoint_map;
  return {
    threadId,
    checkpointNs: typeof checkpointNs === "string" ? checkpointNs : "",
    ...(typeof checkpointId === "string" ? { checkpointId } : {}),
    ...(checkpointMap != null && typeof checkpointMap === "object"
      ? { checkpointMap: checkpointMap as Record<string, unknown> }
      : {}),
  };
}

function taskCheckpoint(state: unknown): ThreadCheckpoint | undefined {
  if (state == null || typeof state !== "object") return undefined;
  const nestedConfig = (state as { config?: unknown }).config;
  return checkpointFromConfig(nestedConfig ?? state);
}

function snapshotTasks(snap: { tasks?: ReadonlyArray<RuntimeTask> }): ThreadTask[] {
  return (snap.tasks ?? []).map((task) => {
    const checkpoint = taskCheckpoint(task.state);
    return {
      id: task.id,
      name: task.name,
      ...(task.path ? { path: [...task.path] } : {}),
      ...(task.result !== undefined ? { result: task.result } : {}),
      ...(task.error !== undefined ? { error: task.error } : {}),
      interrupts: pendingInterrupts(task).flatMap((interrupt) =>
        typeof interrupt.id === "string"
          ? [{ id: interrupt.id, value: interrupt.value }]
          : [],
      ),
      ...(checkpoint ? { checkpoint } : {}),
    };
  });
}

function toThreadState(threadId: string, snap: StateSnapshot, requestedNs?: string): ThreadState {
  const checkpoint = checkpointFromConfig(snap.config);
  const parentCheckpoint = checkpointFromConfig(snap.parentConfig);
  return {
    threadId,
    checkpointId: snap.config.configurable?.checkpoint_id ?? "",
    checkpointNs: checkpoint?.checkpointNs ?? requestedNs ?? "",
    ...(checkpoint?.checkpointMap ? { checkpointMap: checkpoint.checkpointMap } : {}),
    values: (snap.values ?? {}) as ThreadStateValues,
    next: snap.next,
    createdAt: snap.createdAt ?? "",
    metadata: snap.metadata ?? {},
    ...(parentCheckpoint ? { parentCheckpoint } : {}),
    tasks: snapshotTasks(snap),
    awaitingInput: snapshotAwaitingInput(snap),
    interrupts: snapshotInterrupts(snap),
  };
}

/**
 * A resume naming an interrupt that is no longer waiting. The LangGraph SDK
 * reads `name` and `reason: "not_pending"` as a stale answer (another client
 * answered first) and reloads instead of showing an error.
 */
export class UnknownInterruptError extends Error {
  override readonly name = "UnknownInterruptError";
  readonly reason = "not_pending";
  readonly interruptIds: string[];

  constructor(
    interruptId: string,
    readonly pendingIds: string[],
  ) {
    super(`No pending step has interrupt id ${interruptId}.`);
    this.interruptIds = [interruptId];
  }
}

export class LangGraphThreadGraph implements AgentHandle {
  constructor(
    protected readonly compiled: CompiledGraph,
    private readonly recursionLimit?: number,
    private readonly initialGraphState?: Record<string, unknown>,
  ) {}

  async *streamRun(input: RunInput, opts: RunOptions): AsyncIterable<StreamRunChunk> {
    yield* streamRunChunks(this.compiled, await this.runInput(input, opts), {
      ...opts,
      ...(this.recursionLimit !== undefined ? { recursionLimit: this.recursionLimit } : {}),
    });
  }

  /** Validates a resume against the paused checkpoint, then maps the input for LangGraph. */
  protected async runInput(input: RunInput, opts: RunOptions): Promise<object | null> {
    const config = { configurable: { thread_id: opts.threadId } };
    if ("command" in input) {
      const snap = await this.compiled.getState(config);
      const pending = (snap.tasks ?? []).flatMap((task) => pendingInterrupts(task));
      const target = pending.find((it) => it.id === input.command.interruptId);
      // LangGraph reads a resume map keyed by anything but real interrupt ids as one
      // value for every pending interrupt, so each resume must name a pending one.
      if (!target) {
        const pendingIds = pending.flatMap((it) => (typeof it.id === "string" ? [it.id] : []));
        throw new UnknownInterruptError(input.command.interruptId, pendingIds);
      }
      if ("decisions" in input.command && isHumanRequest(target.value)) {
        // An approval decision is not an answer; the human node would store it as one.
        throw new Error("A graph human step takes a response, not an approval decision.");
      }
      if ("response" in input.command && isHumanRequest(target.value) && target.value.choices) {
        const problem = choiceResponseProblem(input.command.response, target.value);
        if (problem) throw new Error(`Invalid answer to human step ${target.value.nodeId}: ${problem}.`);
      }
      if ("decisions" in input.command) {
        return toLangGraphInput({ command: resolvePickedAnswers(input.command, target.value) }, { keyDecisions: true });
      }
    }
    const continuing =
      "graphInput" in input &&
      input.continueFromCheckpoint === true &&
      Boolean((await this.compiled.getState(config)).config?.configurable?.checkpoint_id);
    if (continuing) return null;
    const mapped = toLangGraphInput(input, { keyDecisions: true });
    if ("graphInput" in input && this.initialGraphState && "input" in mapped) {
      return { ...this.initialGraphState, ...mapped };
    }
    return mapped;
  }

  async getState(threadId: string, checkpointId?: string): Promise<ThreadState> {
    const config = {
      configurable: {
        thread_id: threadId,
        ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
      },
    };
    return toThreadState(threadId, await this.compiled.getState(config));
  }

  async *getStateHistory(
    threadId: string,
    options?: StateHistoryOptions,
  ): AsyncIterable<ThreadState> {
    const checkpointNs = options?.checkpointNs;
    const config = {
      configurable: { thread_id: threadId, ...(checkpointNs ? { checkpoint_ns: checkpointNs } : {}) },
    };
    // The checkpointer only appends SQL LIMIT when it receives one; without it
    // the saver materializes every row for the thread and namespace at once.
    const listOptions = {
      ...(options?.limit != null ? { limit: options.limit } : {}),
      ...(options?.beforeCheckpointId != null
        ? { before: { configurable: { checkpoint_id: options.beforeCheckpointId } } }
        : {}),
    };
    for await (const snap of this.compiled.getStateHistory(config, listOptions)) {
      yield toThreadState(threadId, snap, checkpointNs);
    }
  }

  async updateState(threadId: string, values: unknown, asNode?: string): Promise<Checkpoint> {
    const config = { configurable: { thread_id: threadId } };
    const next = await this.compiled.updateState(config, values, asNode);
    return { checkpointId: next.configurable?.checkpoint_id ?? "", threadId };
  }

  /**
   * Writes state as the node that ends a run, so the thread has nothing pending.
   * Without `asNode` LangGraph resumes from the entry, and clients read the
   * pending step as a run in progress.
   */
  async updateStateAsFinished(threadId: string, values: unknown): Promise<Checkpoint> {
    const { edges } = await this.compiled.getGraphAsync();
    const terminal = edges.filter((edge) => edge.target === END && !edge.conditional).map((edge) => edge.source);
    return this.updateState(threadId, values, terminal.length === 1 ? terminal[0] : undefined);
  }
}


export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? String((block as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");
}

function isHumanRequest(value: unknown): value is GraphHumanRequest {
  return (value as { type?: unknown } | undefined)?.type === "graph.human";
}

function choiceResponseProblem(response: unknown, request: GraphHumanRequest): string | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return "expected { picked, note? }";
  const { picked, note } = response as { picked?: unknown; note?: unknown };
  if (note !== undefined && typeof note !== "string") return "note must be text";
  if (!Array.isArray(picked)) return "picked must be a list of choice indexes";
  const count = request.choices?.length ?? 0;
  if (!picked.every((index) => Number.isInteger(index) && index >= 0 && index < count)) {
    return `picked must hold indexes from 0 to ${count - 1}`;
  }
  if (new Set(picked).size !== picked.length) return "picked repeats a choice";
  if (!request.multiple && picked.length > 1) return "this step takes at most one choice";
  return undefined;
}
