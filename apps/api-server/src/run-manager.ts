/**
 * Detached runs behind the standard runs wire. Each run buffers its stream-mode chunks
 * under per-run ordinals (the SSE ids `Last-Event-ID` rejoins from); each thread keeps a
 * small lifecycle log (run started, interrupts answered, run done) for thread watchers.
 */
import { classifyError, type RunInput, type RunOptions, type RunStatus } from "@pizza-bot/core";
import { getLogger, withLogContext } from "@pizza-bot/logging";
import { Emitter, type Unsubscribe } from "./emitter.js";

export interface RunChunk {
  namespace: string[];
  mode: string;
  data: unknown;
}

export type StreamRunFn = (input: RunInput, opts: RunOptions) => AsyncIterable<RunChunk>;

export type MultitaskStrategy = "reject" | "interrupt" | "rollback" | "enqueue";

/** The SDK's `RunStatus`: a run that paused for input ended `success`; a cancelled one is `interrupted`. */
export type WireRunStatus = "pending" | "running" | "error" | "success" | "timeout" | "interrupted";

export interface RunRecord {
  run_id: string;
  thread_id: string;
  assistant_id: string;
  created_at: string;
  updated_at: string;
  status: WireRunStatus;
  metadata: Record<string, unknown>;
  multitask_strategy: MultitaskStrategy;
  kwargs: Record<string, unknown>;
}

export interface StartRunOptions extends Partial<Omit<RunOptions, "threadId" | "signal">> {
  /** Defaults to `interrupt`: a new run supersedes the thread's unfinished ones. */
  multitaskStrategy?: MultitaskStrategy;
  assistantId?: string;
  kwargs?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  /** Runs once the runtime accepts a resume, before its first chunk; a refused one never runs it. */
  onResumeAccepted?: () => void | Promise<void>;
}

export interface RunStart {
  threadId: string;
  runId: string;
  input: RunInput;
}

export interface RunEnd {
  threadId: string;
  runId: string;
  status: RunStatus;
  inputType: "messages" | "resume";
  error?: string;
  /** The resume named an interrupt that is no longer pending; nothing was answered or run. */
  staleResume?: boolean;
  /** The server's shutdown cancelled the run; nobody had stopped it before. */
  shutdown?: boolean;
}

/** `data` is already JSON. `event` is a stream mode, or `metadata`, `error` or `end`. */
export interface RunEvent {
  id?: string;
  event: string;
  namespace: string[];
  data: string;
}

export interface ThreadEvent {
  id?: string;
  event: string;
  data: string;
}

export class RunBusyError extends Error {
  constructor(threadId: string) {
    super(`Thread ${threadId} already has a run in progress.`);
    this.name = "RunBusyError";
  }
}

const DEFAULT_BUFFER_CAP = 4000;
const DEFAULT_EVICT_AFTER_MS = 120_000;
const DEFAULT_CANCEL_WAIT_MS = 10_000;
const ENDED_RUNS_KEPT = 10;
const THREAD_LOG_CAP = 100;

let runCounter = 0;
const newRunId = () => `run_${Date.now().toString(36)}_${runCounter++}`;

// Microseconds since this process started, so a cursor from an earlier process reads as expired.
let nextThreadEventId = Date.now() * 1000;

interface ManagedRun {
  runId: string;
  threadId: string;
  createdAt: Date;
  updatedAt: Date;
  status: "pending" | "running" | RunStatus;
  inputType: RunEnd["inputType"];
  assistantId: string;
  multitaskStrategy: MultitaskStrategy;
  kwargs: Record<string, unknown>;
  metadata: Record<string, unknown>;
  abort: AbortController;
  /** Ordinal 0, kept outside the ring so every replay can open with it. */
  started?: RunEvent;
  events: RunEvent[];
  /** Chunk events evicted from the ring; `events[0]` has ordinal `dropped + 1`. */
  dropped: number;
  nextOrdinal: number;
  done: boolean;
  discarded: boolean;
  waiters: Set<() => void>;
  settled: Promise<void>;
  settle: () => void;
  evictTimer?: ReturnType<typeof setTimeout>;
  staleResume?: boolean;
  shutdown?: boolean;
}

interface ThreadLog {
  events: Array<{ id: number; event: string; data: string }>;
  /** Ids at or below this were trimmed from the log. */
  trimmedThrough?: number;
  firstId: number;
  readers: number;
  closed: boolean;
  waiters: Set<() => void>;
}

export class RunManager {
  private readonly log = getLogger("runs");
  private readonly threads = new Map<string, ManagedRun[]>();
  private readonly threadLogs = new Map<string, ThreadLog>();
  private readonly active = new Set<ManagedRun>();
  private readonly threadsBeingDeleted = new Set<string>();
  private readonly cap: number;
  private readonly evictAfterMs: number;
  private closing = false;
  private readonly startListeners = new Emitter<RunStart>(
    (err, v) => `[run-manager] start listener threw (thread=${v.threadId}): ${classifyError(err)}`,
  );
  private readonly endListeners = new Emitter<RunEnd>(
    (err, v) => `[run-manager] end listener threw (thread=${v.threadId}): ${classifyError(err)}`,
  );

  constructor(
    private readonly streamFn: StreamRunFn,
    opts: { bufferCap?: number; evictAfterMs?: number } = {},
  ) {
    this.cap = opts.bufferCap ?? DEFAULT_BUFFER_CAP;
    this.evictAfterMs = opts.evictAfterMs ?? DEFAULT_EVICT_AFTER_MS;
  }

  start(threadId: string, input: RunInput, opts: StartRunOptions = {}): RunRecord {
    if (this.closing) throw new Error("Cannot start a run while the run manager is shutting down");
    if (this.threadsBeingDeleted.has(threadId)) {
      throw new Error(`Cannot start a run while thread ${threadId} is being deleted`);
    }
    const strategy = opts.multitaskStrategy ?? "interrupt";
    const unfinished = this.unfinished(threadId);
    if (strategy === "reject" && unfinished.length > 0) throw new RunBusyError(threadId);
    if (strategy === "interrupt" || strategy === "rollback") {
      for (const prior of unfinished) prior.abort.abort();
    }

    const { multitaskStrategy: _s, assistantId, kwargs, metadata, onResumeAccepted, ...runOpts } = opts;
    const runId = runOpts.runId ?? newRunId();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const now = new Date();
    const run: ManagedRun = {
      runId,
      threadId,
      createdAt: now,
      updatedAt: now,
      status: "pending",
      inputType: "command" in input ? "resume" : "messages",
      assistantId: assistantId ?? "pizza-bot",
      multitaskStrategy: strategy,
      kwargs: kwargs ?? {},
      metadata: metadata ?? {},
      abort: new AbortController(),
      events: [],
      dropped: 0,
      nextOrdinal: 0,
      done: false,
      discarded: false,
      waiters: new Set(),
      settled,
      settle,
    };
    const runs = this.threads.get(threadId) ?? [];
    runs.push(run);
    this.threads.set(threadId, runs);
    this.active.add(run);
    this.log.info("Run created", {
      event: "run.created",
      threadId,
      runId,
      inputType: run.inputType,
      strategy,
      messageCount: "messages" in input ? input.messages.length : undefined,
    });
    const priors = unfinished.map((prior) => prior.settled);
    void withLogContext({ threadId, runId }, async () => {
      // One run writes a thread's checkpoints at a time, whichever strategy queued it.
      // A run cancelled while queued never writes, so it ends without waiting its turn.
      await Promise.race([Promise.all(priors), aborted(run.abort.signal)]);
      if (run.abort.signal.aborted) {
        // A joiner still sees the run open before it ends.
        run.started = startedEvent(run);
        run.nextOrdinal = 1;
        this.finish(run, "cancelled");
        return;
      }
      await this.pump(run, input, { ...runOpts, threadId, runId, signal: run.abort.signal }, onResumeAccepted);
    });
    return toRecord(run);
  }

  get(threadId: string, runId: string): RunRecord | undefined {
    const run = this.find(threadId, runId);
    return run ? toRecord(run) : undefined;
  }

  /** Newest first. */
  list(threadId: string): RunRecord[] {
    return [...(this.threads.get(threadId) ?? [])].reverse().map(toRecord);
  }

  isRunning(threadId: string): boolean {
    return this.unfinished(threadId).length > 0;
  }

  async whenIdle(): Promise<void> {
    await Promise.all([...this.active].map((run) => run.settled));
  }

  cancel(threadId: string, runId?: string): boolean {
    const targets = this.unfinished(threadId).filter((run) => runId === undefined || run.runId === runId);
    for (const run of targets) {
      run.abort.abort();
      this.log.info("Run cancellation requested", { event: "run.cancel_requested", threadId, runId: run.runId });
    }
    return targets.length > 0;
  }

  async cancelAndWait(
    threadId: string,
    runId?: string,
    timeoutMs = DEFAULT_CANCEL_WAIT_MS,
  ): Promise<{ accepted: boolean; settled: boolean }> {
    const targets = this.unfinished(threadId).filter((run) => runId === undefined || run.runId === runId);
    if (targets.length === 0) return { accepted: false, settled: false };
    this.cancel(threadId, runId);
    return { accepted: true, settled: await settlesWithin(Promise.all(targets.map((run) => run.settled)), timeoutMs) };
  }

  /** Refuse new runs, abort every active run, wait for them, then end every open stream. */
  async shutdown(): Promise<void> {
    this.closing = true;
    for (const run of this.active) {
      if (!run.abort.signal.aborted) run.shutdown = true;
      run.abort.abort();
    }
    await this.whenIdle();
    for (const log of this.threadLogs.values()) closeLog(log);
    this.threadLogs.clear();
  }

  /** Fences the thread against new runs until the returned release is called. */
  async beginThreadDeletion(threadId: string): Promise<() => void> {
    this.threadsBeingDeleted.add(threadId);
    const unfinished = this.unfinished(threadId);
    // Deleted threads get no run-end bookkeeping.
    for (const run of unfinished) {
      run.discarded = true;
      run.abort.abort();
    }
    await Promise.all(unfinished.map((run) => run.settled));
    for (const run of this.threads.get(threadId) ?? []) {
      if (run.evictTimer) clearTimeout(run.evictTimer);
      this.wake(run);
    }
    this.threads.delete(threadId);
    const log = this.threadLogs.get(threadId);
    if (log) closeLog(log);
    this.threadLogs.delete(threadId);
    return () => {
      this.threadsBeingDeleted.delete(threadId);
    };
  }

  /** A resume starts once the runtime accepts it; a refused one never does. */
  onStart(listener: (start: RunStart) => void): Unsubscribe {
    return this.startListeners.subscribe(listener);
  }

  onEnd(listener: (end: RunEnd) => void): Unsubscribe {
    return this.endListeners.subscribe(listener);
  }

  /**
   * A run's events after `lastEventId`, then `end`. No id reads only what comes next;
   * `-1` replays from the start. A cursor older than the ring re-sends `metadata`, which
   * the SDK reads as a replay boundary, before the oldest event still held.
   */
  join(
    threadId: string,
    runId: string,
    opts: { lastEventId?: string | undefined; signal?: AbortSignal } = {},
  ): AsyncIterable<RunEvent> | undefined {
    const run = this.find(threadId, runId);
    return run ? this.read(run, opts.lastEventId, opts.signal) : undefined;
  }

  /**
   * A thread's lifecycle events: `metadata` as each run starts and ends (`status:
   * "run_done"`) and `interrupts` as a run answers them. Follows the thread until the
   * signal aborts, the thread is deleted or the manager shuts down. A cursor this log
   * can't continue from opens with a `gap`.
   */
  async *followThread(
    threadId: string,
    opts: { lastEventId?: string | undefined; signal?: AbortSignal } = {},
  ): AsyncIterable<ThreadEvent> {
    if (this.closing || this.threadsBeingDeleted.has(threadId)) return;
    const log = this.threadLog(threadId);
    log.readers++;
    try {
      const position = startPosition(log, opts.lastEventId);
      if (position.gap) yield { event: "gap", data: JSON.stringify({ reason: position.gap }) };
      let cursor = position.afterId;
      const signal = opts.signal;
      while (!log.closed && !signal?.aborted) {
        if (log.trimmedThrough !== undefined && cursor < log.trimmedThrough) {
          cursor = log.trimmedThrough;
          yield { event: "gap", data: JSON.stringify({ reason: "expired" }) };
          continue;
        }
        const next = log.events.find((event) => event.id > cursor);
        if (next) {
          cursor = next.id;
          yield { id: String(next.id), event: next.event, data: next.data };
          continue;
        }
        await waitOn(log.waiters, signal);
      }
    } finally {
      log.readers--;
      this.collectThreadLog(threadId);
    }
  }

  private async *read(run: ManagedRun, lastEventId: string | undefined, signal?: AbortSignal): AsyncIterable<RunEvent> {
    let cursor = resumeOrdinal(run, lastEventId);
    for (;;) {
      if (signal?.aborted) return;
      if (run.started) {
        if (cursor === 0 || cursor <= run.dropped) {
          yield run.started;
          cursor = Math.max(1, run.dropped + 1);
          continue;
        }
        if (cursor < run.nextOrdinal) {
          const event = run.events[cursor - run.dropped - 1]!;
          cursor++;
          yield event;
          continue;
        }
      }
      if (run.done) {
        if (!run.discarded) {
          yield { event: "end", namespace: [], data: JSON.stringify({ run_id: run.runId, status: wireStatus(run.status) }) };
        }
        return;
      }
      await waitOn(run.waiters, signal);
    }
  }

  private async pump(
    run: ManagedRun,
    input: RunInput,
    opts: RunOptions,
    onResumeAccepted?: () => void | Promise<void>,
  ): Promise<void> {
    run.status = "running";
    run.updatedAt = new Date();
    run.started = startedEvent(run);
    run.nextOrdinal = 1;
    this.publish(run.threadId, "metadata", run.started.data);
    this.log.info("Run started", { event: "run.started", threadId: run.threadId, runId: run.runId });
    this.wake(run);

    // The runtime validates a resume before yielding, so an answer counts only once it does.
    let accepted = !("command" in input);
    const emitStart = () => this.startListeners.emit({ threadId: run.threadId, runId: run.runId, input });
    if (accepted) emitStart();
    const accept = async () => {
      if (accepted || !("command" in input)) return;
      accepted = true;
      emitStart();
      this.publish(run.threadId, "interrupts", JSON.stringify({ run_id: run.runId, answered: [input.command.interruptId] }));
      await onResumeAccepted?.();
    };
    let interrupted = false;
    let error: string | undefined;
    try {
      for await (const chunk of this.streamFn(input, opts)) {
        if (opts.signal?.aborted) break;
        await accept();
        if (chunk.namespace.length === 0 && chunk.mode === "updates" && hasInterrupt(chunk.data)) interrupted = true;
        this.append(run, chunk.mode, chunk.namespace, serialiseAsDict(chunk.data, { keepChunkTypes: chunk.mode === "messages" }));
      }
      if (!opts.signal?.aborted) await accept();
    } catch (err) {
      if (!opts.signal?.aborted) {
        error = err instanceof Error ? err.message : String(err);
        if (!accepted && isStaleResume(err)) run.staleResume = true;
        this.log.error("Run failed", err, { event: "run.failed", threadId: run.threadId, runId: run.runId });
        this.append(run, "error", [], JSON.stringify(serializeError(err)));
      }
    }
    const status: RunStatus = opts.signal?.aborted
      ? "cancelled"
      : error !== undefined
        ? "error"
        : interrupted
          ? "interrupted"
          : "success";
    this.finish(run, status, error);
  }

  private append(run: ManagedRun, event: string, namespace: string[], data: string): void {
    run.events.push({ id: String(run.nextOrdinal++), event, namespace, data });
    if (run.events.length > this.cap) {
      run.events.shift();
      run.dropped++;
    }
    this.wake(run);
  }

  private finish(run: ManagedRun, status: RunStatus, error?: string): void {
    run.status = status;
    run.done = true;
    run.updatedAt = new Date();
    this.active.delete(run);
    this.wake(run);
    if (!run.discarded) {
      this.publish(run.threadId, "metadata", JSON.stringify({ run_id: run.runId, status: "run_done" }));
      this.log.info("Run ended", { event: "run.ended", threadId: run.threadId, runId: run.runId, status });
      this.endListeners.emit({
        threadId: run.threadId,
        runId: run.runId,
        status,
        inputType: run.inputType,
        ...(error !== undefined ? { error } : {}),
        ...(run.staleResume ? { staleResume: true } : {}),
        ...(run.shutdown ? { shutdown: true } : {}),
      });
      run.evictTimer = setTimeout(() => this.evict(run), this.evictAfterMs);
      (run.evictTimer as { unref?: () => void }).unref?.();
      this.trimEnded(run.threadId);
    }
    run.settle();
  }

  private trimEnded(threadId: string): void {
    const runs = this.threads.get(threadId);
    if (!runs) return;
    const ended = runs.filter((run) => run.done);
    for (const run of ended.slice(0, Math.max(0, ended.length - ENDED_RUNS_KEPT))) this.evict(run);
  }

  private evict(run: ManagedRun): void {
    if (run.evictTimer) clearTimeout(run.evictTimer);
    const runs = this.threads.get(run.threadId);
    if (!runs) return;
    const kept = runs.filter((candidate) => candidate !== run);
    if (kept.length > 0) this.threads.set(run.threadId, kept);
    else this.threads.delete(run.threadId);
    this.collectThreadLog(run.threadId);
  }

  private publish(threadId: string, event: string, data: string): void {
    if (this.threadsBeingDeleted.has(threadId)) return;
    const log = this.threadLog(threadId);
    log.events.push({ id: nextThreadEventId++, event, data });
    if (log.events.length > THREAD_LOG_CAP) log.trimmedThrough = log.events.shift()!.id;
    for (const wake of log.waiters) wake();
  }

  private threadLog(threadId: string): ThreadLog {
    let log = this.threadLogs.get(threadId);
    if (!log) {
      log = { events: [], firstId: nextThreadEventId, readers: 0, closed: false, waiters: new Set() };
      this.threadLogs.set(threadId, log);
    }
    return log;
  }

  /** A log nobody reads goes with its thread's last run; a later cursor into it reads as expired. */
  private collectThreadLog(threadId: string): void {
    const log = this.threadLogs.get(threadId);
    if (!log || log.readers > 0 || this.threads.has(threadId)) return;
    this.threadLogs.delete(threadId);
  }

  private find(threadId: string, runId: string): ManagedRun | undefined {
    return this.threads.get(threadId)?.find((run) => run.runId === runId);
  }

  private unfinished(threadId: string): ManagedRun[] {
    return (this.threads.get(threadId) ?? []).filter((run) => !run.done);
  }

  private wake(run: ManagedRun): void {
    for (const wake of run.waiters) wake();
  }
}

function startedEvent(run: ManagedRun): RunEvent {
  return { id: "0", event: "metadata", namespace: [], data: JSON.stringify({ run_id: run.runId, attempt: 1 }) };
}

function toRecord(run: ManagedRun): RunRecord {
  return {
    run_id: run.runId,
    thread_id: run.threadId,
    assistant_id: run.assistantId,
    created_at: run.createdAt.toISOString(),
    updated_at: run.updatedAt.toISOString(),
    status: wireStatus(run.status),
    metadata: run.metadata,
    multitask_strategy: run.multitaskStrategy,
    kwargs: run.kwargs,
  };
}

export function wireStatus(status: ManagedRun["status"]): WireRunStatus {
  switch (status) {
    case "interrupted":
      return "success";
    case "cancelled":
      return "interrupted";
    default:
      return status;
  }
}

function resumeOrdinal(run: ManagedRun, lastEventId: string | undefined): number {
  if (lastEventId === undefined) return run.nextOrdinal;
  const id = Number(lastEventId);
  return Number.isInteger(id) && id >= -1 ? id + 1 : 0;
}

function startPosition(log: ThreadLog, lastEventId: string | undefined): { afterId: number; gap?: string } {
  const lastId = log.events.at(-1)?.id;
  const oldest = log.trimmedThrough ?? -1;
  if (lastEventId === undefined) return { afterId: lastId ?? log.firstId - 1 };
  const id = lastEventId === "-" ? 0 : Number(lastEventId);
  if (!Number.isFinite(id) || id <= 0) return { afterId: oldest };
  if (id < log.firstId || id < oldest) return { afterId: oldest, gap: "expired" };
  if (lastId === undefined || id > lastId) return { afterId: oldest, gap: "unknown_id" };
  return { afterId: id };
}

function closeLog(log: ThreadLog): void {
  log.closed = true;
  for (const wake of log.waiters) wake();
}

function hasInterrupt(data: unknown): boolean {
  return data !== null && typeof data === "object" && "__interrupt__" in data;
}

/**
 * JSON with LangChain messages written as their dicts (`{ ...kwargs, type }`), as the SDK
 * reads them. With `keepChunkTypes`, a message chunk keeps its class name (`AIMessageChunk`):
 * the SDK replays a `messages` chunk over a message it already read only when the type
 * says it is a chunk, and overwrites it with the partial otherwise.
 */
export function serialiseAsDict(value: unknown, opts: { keepChunkTypes?: boolean } = {}): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, replaced: unknown) {
    const raw = this[key];
    if (raw !== null && typeof raw === "object" && typeof (raw as { toDict?: unknown }).toDict === "function") {
      const { type, data } = (raw as { toDict: () => { type: string; data: Record<string, unknown> } }).toDict();
      const className = (raw as { lc_id?: unknown }).lc_id;
      const chunkType = Array.isArray(className) ? className.at(-1) : undefined;
      const keepChunk = opts.keepChunkTypes && typeof chunkType === "string" && chunkType.endsWith("MessageChunk");
      return { ...data, type: keepChunk ? chunkType : type };
    }
    return replaced;
  }) ?? "null";
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const extra = error as Error & { reason?: unknown; interruptIds?: unknown; pendingIds?: unknown };
    return {
      ...taggedError(error, error.name, error.message),
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      ...(extra.interruptIds !== undefined ? { interrupt_ids: extra.interruptIds } : {}),
      ...(extra.pendingIds !== undefined ? { pending_ids: extra.pendingIds } : {}),
    };
  }
  return taggedError(error, "Error", JSON.stringify(error));
}

/**
 * The SDK's StreamError drops `code` but reads `name` over `error`, so a code the client could
 * not derive itself travels as the name. Otherwise the real name must survive: the SDK
 * recognizes a stale answer by `UnknownInterruptError`.
 * TODO: send only `code` once StreamError keeps it (https://github.com/langchain-ai/langgraphjs/issues/3627).
 */
function taggedError(error: unknown, name: string, message: string): Record<string, unknown> {
  const code = classifyError(error);
  return { error: name, message, code, ...(classifyError({ name, message }) !== code ? { name: code } : {}) };
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function waitOn(waiters: Set<() => void>, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      waiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
    // An abort between the caller's check and this listener never fires again.
    if (signal?.aborted) done();
  });
}

async function settlesWithin(settled: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      settled.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isStaleResume(err: unknown): boolean {
  return err instanceof Error && err.name === "UnknownInterruptError" && (err as { reason?: unknown }).reason === "not_pending";
}
