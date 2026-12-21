import {
  ASSISTANT_ID,
  classifyError,
  CUT_OFF_TOOL_CALLS_CHANNEL,
  type HitlDecision,
  type AttachmentMeta,
  type ThreadState,
  type ThreadStateValues,
  BLANK_TURN_CHANNEL,
} from "@pizza-bot/core";
import {
  buildBatchResumeCommand,
  messagesToUI,
  sealOpenToolCalls,
  usageFromMessages,
  overlayInterrupt,
  parseInterruptActions,
  interruptCard,
  type UIPartLike,
  type ThreadSlice,
  type StreamStatus,
  type RawMessage,
  type DelegationInfo,
  type UIMessageLike,
} from "@/projection";
import { Client, HttpAgentServerAdapter, type DefaultValues } from "@langchain/langgraph-sdk";
import {
  StreamController,
  messagesProjection,
  type RootSnapshot,
  type SubagentMap,
} from "@langchain/langgraph-sdk/stream";
import { ApiClient, errorMessage } from "./api-client.js";
import { resolveApiBase, resolveApiHeaders } from "./api-config.js";

// Controllers live outside React so background threads continue while only the
// active pane is mounted.
const EMPTY_SLICE: ThreadSlice = {
  messages: [],
  delegations: {},
  status: "idle",
  errorText: undefined,
  errorCode: undefined,
  attached: false,
  queued: [],
  usage: undefined,
  blankTurn: null,
  retryingCutOff: false,
};

export type HydrationStatus = "unattached" | "loading" | "ready" | "error";

export interface ProtocolThreadSlice extends ThreadSlice {
  hydrationStatus: HydrationStatus;
  hydrationError?: string | undefined;
}

const EMPTY_PROTOCOL_SLICE: ProtocolThreadSlice = {
  ...EMPTY_SLICE,
  hydrationStatus: "unattached",
  hydrationError: undefined,
};

/** The thread fields that change per run phase rather than per streamed token. */
export type ProtocolThreadMeta = Pick<ProtocolThreadSlice, "status" | "delegations" | "usage">;

const EMPTY_PROTOCOL_META: ProtocolThreadMeta = {
  status: EMPTY_PROTOCOL_SLICE.status,
  delegations: EMPTY_PROTOCOL_SLICE.delegations,
  usage: EMPTY_PROTOCOL_SLICE.usage,
};

// Each SDK run holds two HTTP/1.1 SSE sockets; leave capacity for commands and metadata.
const MAX_PARALLEL_BROWSER_RUNS = 2;

interface ThreadEntry {
  threadId: string;
  client: Client;
  controller: StreamController<DefaultValues>;
  transport: HttpAgentServerAdapter;
  release: () => void;
  unsub: Array<() => void>;
  needsInitialBinding: boolean;
  draftHydration: { bypassStateRead: boolean };
  hydrationStatus: HydrationStatus;
  hydrationError?: unknown;
  hydrationPromise?: Promise<void>;
  resolvedHydrationError?: unknown;
  runId?: string;
  queued: QueuedSteer[];
  steerCancellationPending: boolean;
  // An approval or answer still being sent; closing the transport would abort it.
  respondsInFlight: number;
  // HITL resumes require one decision per gated call in the current interrupt.
  pendingInterruptCount?: number;
  // Replayed delegation timestamps reflect page load, not actual execution.
  liveDelegationIds: Set<string>;
  // The SDK re-stamps completedAt whenever a later root `values` frame carries
  // the task's ToolMessage, so keep the first one observed.
  delegationCompletedAt: Map<string, number>;
  lastAccessed: number;
}

export interface SubagentTranscriptHandle {
  subscribe: (cb: () => void) => () => void;
  getMessages: () => UIMessageLike[];
  release: () => void;
}

interface QueuedSteer {
  text: string;
  model?: string;
  attachments?: AttachmentMeta[];
  /** Re-runs the unanswered turn instead of sending `text`, which only labels the chip. */
  retry?: true;
}

const QUEUED_RETRY_LABEL = "Retry";

export interface ThreadSnapshot {
  messages: UIMessageLike[];
  phase: "running" | "waiting" | "idle";
  /** The pending question or approval as the chat's card, when an agent's tool call is paused. */
  pending?: { card: Extract<UIPartLike, { type: `tool-${string}` }>; count: number };
}

function agentInterrupt(interrupts: ThreadState["interrupts"]): NonNullable<ThreadState["interrupts"]>[number] | undefined {
  return interrupts?.find((pending) => Array.isArray((pending.value as { actionRequests?: unknown })?.actionRequests));
}

/** A graph's human-node pause has no tool call to show, so only agent interrupts yield a card. */
export function pendingCard(interrupts: ThreadState["interrupts"]): ThreadSnapshot["pending"] {
  const first = agentInterrupt(interrupts);
  if (!first) return undefined;
  const { actions, allowedDecisions } = parseInterruptActions(first.value);
  if (actions.length === 0) return undefined;
  return { card: interruptCard(first.id, actions, allowedDecisions), count: actions.length };
}

/** `next` alone misreads a run cut short by a server restart as still running. */
export function snapshotPhase(state: Pick<ThreadState, "next" | "awaitingInput" | "running">): ThreadSnapshot["phase"] {
  if (state.awaitingInput) return "waiting";
  return (state.running ?? state.next.length > 0) ? "running" : "idle";
}

function withPending(pending: ThreadSnapshot["pending"]): Pick<ThreadSnapshot, "pending"> {
  return pending ? { pending } : {};
}

export class ProtocolStreamStore {
  private readonly entries = new Map<string, ThreadEntry>();
  private readonly slices = new Map<string, ProtocolThreadSlice>();
  private readonly metas = new Map<string, ProtocolThreadMeta>();
  private readonly persistedThreadIds = new Set<string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly globalListeners = new Set<() => void>();
  private readonly runCompletionListeners = new Set<(threadId: string) => void>();
  private readonly activeRunThreads = new Set<string>();
  private readonly pendingRunThreads: string[] = [];
  private readonly pendingRunThreadSet = new Set<string>();
  /** Input queued behind a released paused thread's approval, restored when it reattaches. */
  private readonly parkedQueues = new Map<string, QueuedSteer[]>();
  private knownSnapshot: string[] = [];
  private runningSnapshot: string[] = [];
  private readonly apiBase = resolveApiBase();
  private readonly apiHeaders = resolveApiHeaders();
  private readonly apiClient = new ApiClient({
    baseUrl: this.apiBase,
    headers: this.apiHeaders,
  });

  constructor(
    private readonly maxInactiveControllers = 12,
    private readonly maxParallelRuns = MAX_PARALLEL_BROWSER_RUNS,
  ) {}

  /** A thread's checkpointed messages and run phase, read without attaching a stream. */
  async readSnapshot(threadId: string): Promise<ThreadSnapshot> {
    const state = await this.apiClient.getState(threadId);
    const phase = snapshotPhase(state);
    let messages = messagesToUI((state.values.messages ?? []) as unknown as RawMessage[], threadId);
    const pending = state.awaitingInput ? pendingCard(state.interrupts) : undefined;
    const paused = state.awaitingInput ? agentInterrupt(state.interrupts) : undefined;
    if (paused) {
      const { actions, allowedDecisions } = parseInterruptActions(paused.value);
      messages = overlayInterrupt(messages, paused.id, actions, allowedDecisions);
    }
    // A run that ended leaves no tool call running, whatever its checkpoint holds.
    if (phase === "idle") messages = sealOpenToolCalls(messages);
    return { messages, phase, ...withPending(pending) };
  }

  /** Answers a paused thread read through `readSnapshot`, without attaching a stream. */
  async answerSnapshot(
    threadId: string,
    pending: NonNullable<ThreadSnapshot["pending"]>,
    decision: HitlDecision,
    editedArgs?: unknown,
    editedName?: string,
    message?: string,
  ): Promise<void> {
    const command = buildBatchResumeCommand(pending.card.toolCallId, decision, pending.count, editedArgs, editedName, message);
    await this.apiClient.respond(threadId, command);
  }

  getSlice(threadId: string | null): ProtocolThreadSlice {
    return (threadId ? this.slices.get(threadId) : undefined) ?? EMPTY_PROTOCOL_SLICE;
  }

  // useSyncExternalStore requires snapshot identity to remain stable when unchanged.
  getMeta(threadId: string | null): ProtocolThreadMeta {
    const slice = threadId ? this.slices.get(threadId) : undefined;
    if (!threadId || !slice) return EMPTY_PROTOCOL_META;
    const prev = this.metas.get(threadId);
    if (
      prev &&
      prev.status === slice.status &&
      prev.delegations === slice.delegations &&
      prev.usage === slice.usage
    ) {
      return prev;
    }
    const next = { status: slice.status, delegations: slice.delegations, usage: slice.usage };
    this.metas.set(threadId, next);
    return next;
  }

  subscribe(threadId: string, listener: () => void): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    const entry = this.entries.get(threadId);
    if (entry) entry.lastAccessed = Date.now();
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.listeners.delete(threadId);
      this.disposeIdleController(threadId);
      this.evictInactiveControllers();
    };
  }

  subscribeGlobal(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  subscribeRunCompletions(listener: (threadId: string) => void): () => void {
    this.runCompletionListeners.add(listener);
    return () => this.runCompletionListeners.delete(listener);
  }

  knownThreadIds(): string[] {
    const next = [...this.slices.keys()];
    const prev = this.knownSnapshot;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return prev;
    this.knownSnapshot = next;
    return next;
  }

  // useSyncExternalStore requires snapshot identity to remain stable when unchanged.
  runningThreadIds(): string[] {
    const next: string[] = [];
    for (const [id, slice] of this.slices) if (slice.status === "streaming") next.push(id);
    const prev = this.runningSnapshot;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return prev;
    this.runningSnapshot = next;
    return next;
  }

  private entry(threadId: string, persisted = false): ThreadEntry {
    let e = this.entries.get(threadId);
    if (e) {
      e.lastAccessed = Date.now();
      return e;
    }
    const serverBacked = persisted || this.persistedThreadIds.has(threadId);
    const client = new Client({ apiUrl: this.apiBase, defaultHeaders: this.apiHeaders });
    const transport = new HttpAgentServerAdapter({
      apiUrl: this.apiBase,
      ...(serverBacked ? { threadId } : {}),
      defaultHeaders: this.apiHeaders,
    });
    const draftHydration = { bypassStateRead: false };
    if (!serverBacked && transport.getState) {
      const getState = transport.getState.bind(transport);
      transport.getState = async () => {
        if (draftHydration.bypassStateRead) {
          draftHydration.bypassStateRead = false;
          return null;
        }
        return getState();
      };
    }
    const controller = new StreamController({
      assistantId: ASSISTANT_ID,
      client,
      ...(serverBacked ? { threadId } : {}),
      transport,
      // The server replaces client message IDs, so SDK optimistic echoes would
      // survive beside the committed message and render the user turn twice.
      optimistic: false,
      onCreated: (info) => {
        this.persistedThreadIds.add(threadId);
        const ent = this.entries.get(threadId);
        if (ent) ent.runId = info.runId;
        this.recompute(threadId);
      },
      onCompleted: () => {
        const ent = this.entries.get(threadId);
        const completedLocalRun = ent?.runId !== undefined;
        if (ent) ent.runId = undefined;
        this.activeRunThreads.delete(threadId);
        this.recompute(threadId);
        if (completedLocalRun) {
          for (const listener of this.runCompletionListeners) listener(threadId);
        }
        this.drainQueued(threadId);
        this.disposeIdleController(threadId);
        this.evictInactiveControllers();
        this.pumpRunQueue();
      },
    });
    // The store owns controller lifetime independently of the active pane.
    const release = controller.activate();
    const recompute = () => this.recompute(threadId);
    const unsub = [
      controller.rootStore.subscribe(recompute),
      controller.subagentStore.subscribe(recompute),
    ];
    e = {
      threadId,
      client,
      controller,
      transport,
      release,
      unsub,
      needsInitialBinding: !serverBacked,
      draftHydration,
      hydrationStatus: "unattached",
      queued: this.parkedQueues.get(threadId) ?? [],
      steerCancellationPending: false,
      respondsInFlight: 0,
      liveDelegationIds: new Set(),
      delegationCompletedAt: new Map(),
      lastAccessed: Date.now(),
    };
    this.parkedQueues.delete(threadId);
    this.entries.set(threadId, e);
    this.evictInactiveControllers(threadId);
    return e;
  }

  disposeThread(threadId: string): void {
    this.disposeController(threadId);
    this.parkedQueues.delete(threadId);
    this.activeRunThreads.delete(threadId);
    this.pendingRunThreadSet.delete(threadId);
    this.persistedThreadIds.delete(threadId);
    this.slices.delete(threadId);
    this.metas.delete(threadId);
    this.listeners.delete(threadId);
    this.runningSnapshot = this.runningSnapshot.filter((id) => id !== threadId);
    for (const listener of this.globalListeners) listener();
    this.pumpRunQueue();
  }

  private disposeController(threadId: string): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    for (const unsub of entry.unsub) unsub();
    entry.release();
    // The SDK's dispose waits seconds on a paused thread's parked pump before it
    // aborts the SSE fetches; closing the transport we own frees the sockets now.
    void entry.transport.close().catch(() => undefined);
    if (entry.queued.length > 0) this.parkedQueues.set(threadId, entry.queued);
    this.entries.delete(threadId);
  }

  private disposeIdleController(threadId: string): void {
    const entry = this.entries.get(threadId);
    // A paused thread's controller holds two SSE sockets until disposed; its
    // waiting state comes from the server's thread rows, and reopening rehydrates.
    if (entry && this.releasable(threadId, entry)) this.disposeController(threadId);
  }

  // Bound live controllers: evict only unobserved threads with no run in flight
  // (their slice survives for reopen; the SDK rehydrates from the server on demand).
  private evictInactiveControllers(preserveThreadId?: string): void {
    if (this.entries.size <= this.maxInactiveControllers) return;
    const candidates = [...this.entries.entries()]
      .filter(([threadId, entry]) => threadId !== preserveThreadId && this.releasable(threadId, entry))
      .sort(([, left], [, right]) => left.lastAccessed - right.lastAccessed);
    for (const [threadId] of candidates) {
      if (this.entries.size <= this.maxInactiveControllers) break;
      this.disposeController(threadId);
    }
  }

  private releasable(threadId: string, entry: ThreadEntry): boolean {
    const status = this.slices.get(threadId)?.status;
    return (
      !entry.runId &&
      !this.activeRunThreads.has(threadId) &&
      !entry.hydrationPromise &&
      !entry.steerCancellationPending &&
      entry.respondsInFlight === 0 &&
      // Input queued behind an approval cannot drain until the interrupt clears, so it can be parked.
      (entry.queued.length === 0 || status === "interrupted") &&
      (this.listeners.get(threadId)?.size ?? 0) === 0 &&
      status !== "streaming"
    );
  }

  private recompute(threadId: string): void {
    const e = this.entries.get(threadId);
    if (!e) return;
    const root = e.controller.rootStore.getSnapshot() as RootSnapshot;
    const subagents = e.controller.subagentStore.getSnapshot() as SubagentMap;

    const rawMessages = root.messages as unknown as RawMessage[];
    let messages: UIMessageLike[] = messagesToUI(rawMessages, threadId);

    const usage = usageFromMessages(rawMessages);

    if (root.interrupt) {
      const { actions, allowedDecisions } = parseInterruptActions(root.interrupt.value);
      messages = overlayInterrupt(messages, root.interrupt.id ?? "interrupt", actions, allowedDecisions);
      e.pendingInterruptCount = actions.length;
    } else {
      e.pendingInterruptCount = undefined;
    }

    const batchByCallId = taskCallBatches(rawMessages);
    const taskErrors = taskCallErrors(rawMessages);
    const delegations: Record<string, DelegationInfo> = {};
    for (const s of subagents.values()) {
      const batchId = batchByCallId.get(s.id);
      const taskError = taskErrors.get(s.id);
      if (root.isLoading) e.liveDelegationIds.add(s.id);
      const live = e.liveDelegationIds.has(s.id);
      if (live && s.completedAt && !e.delegationCompletedAt.has(s.id)) {
        e.delegationCompletedAt.set(s.id, s.completedAt.getTime());
      }
      const completedAt = live ? e.delegationCompletedAt.get(s.id) : undefined;
      delegations[s.id] = {
        delegationId: s.id,
        subagent: s.name,
        ...(s.taskInput ? { title: s.taskInput } : {}),
        // A pending interrupt halts the whole graph, so no in-flight delegation
        // is making progress: it is blocked on the user, not merely running.
        status:
          taskError !== undefined || s.status === "error"
            ? "error"
            : s.status === "complete"
              ? "completed"
              : root.interrupt
                ? "awaiting-input"
                : "running",
        ...(s.output !== undefined ? { output: s.output } : {}),
        ...(s.error || taskError ? { errorText: s.error ?? taskError } : {}),
        ...(live && s.startedAt ? { startedAt: s.startedAt.getTime() } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
        parentId: s.parentId,
        depth: s.depth,
        ...(batchId ? { batchId } : {}),
      };
    }

    // A successful hydration can briefly retain the error that triggered it.
    const rootError =
      root.error && root.error !== e.resolvedHydrationError ? root.error : undefined;
    const status: StreamStatus = e.hydrationStatus === "error" || rootError
      ? "error"
      : root.interrupt
        ? "interrupted"
        : root.isLoading
          ? "streaming"
          : "idle";

    // The run error wins over the hydration error: it reflects the user's most
    // recent action (a failed send), while hydration failed on thread open.
    const surfacedError =
      rootError ?? (e.hydrationStatus === "error" ? e.hydrationError : undefined);
    const errorText = status === "error" ? surfacedMessage(surfacedError) : undefined;
    const errorCode = errorText !== undefined ? classifyError(surfacedError) : undefined;
    const values = root.values as ThreadStateValues | undefined;
    const blankTurn = values?.[BLANK_TURN_CHANNEL] ?? null;
    // The channel outlives a stopped run until the next run resets it.
    const retryingCutOff = root.isLoading && (values?.[CUT_OFF_TOOL_CALLS_CHANNEL]?.length ?? 0) > 0;

    if (e.hydrationStatus === "ready" && !root.isLoading && !root.interrupt) {
      messages = sealOpenToolCalls(messages);
    }

    const next: ProtocolThreadSlice = {
      messages,
      delegations,
      status,
      errorText,
      errorCode,
      blankTurn,
      retryingCutOff,
      ...(e.runId ? { runId: e.runId } : { runId: undefined }),
      attached: e.hydrationStatus === "ready",
      hydrationStatus: e.hydrationStatus,
      hydrationError:
        e.hydrationStatus === "error" ? surfacedMessage(e.hydrationError) : undefined,
      queued: e.queued.map((q) => q.text),
      usage,
    };
    this.commit(threadId, next);
  }

  private commit(threadId: string, next: ProtocolThreadSlice): void {
    const prev = this.slices.get(threadId);
    if (prev) {
      // Projection folds allocate fresh objects; reuse unchanged ones so
      // equality and subscribers can compare by identity.
      next.messages = shareArray(prev.messages, next.messages);
      next.queued = shareArray(prev.queued, next.queued);
      if (plainDataEqual(prev.delegations, next.delegations)) next.delegations = prev.delegations;
      if (plainDataEqual(prev.usage, next.usage)) next.usage = prev.usage;
      if (sliceEqual(prev, next)) return;
    }
    this.slices.set(threadId, next);
    const set = this.listeners.get(threadId);
    if (set) for (const l of set) l();
    // A resumed or rejoined run can settle without the SDK calling onCompleted.
    if (prev?.status === "streaming" && next.status !== "streaming") {
      queueMicrotask(() => {
        this.disposeIdleController(threadId);
        this.evictInactiveControllers();
      });
    }
    // Global subscribers derive only thread membership and streaming status.
    if (!prev || prev.status !== next.status) {
      for (const l of this.globalListeners) l();
    }
  }

  async attach(threadId: string, hydrate: boolean): Promise<void> {
    if (hydrate) this.persistedThreadIds.add(threadId);
    const e = this.entry(threadId, hydrate);
    if (e.hydrationStatus === "ready") return;
    if (e.hydrationPromise) return e.hydrationPromise;
    if (!hydrate) {
      e.hydrationStatus = "ready";
      e.hydrationError = undefined;
      this.recompute(threadId);
      return;
    }

    const previousHydrationError = e.hydrationError;
    e.hydrationStatus = "loading";
    e.hydrationError = undefined;
    e.resolvedHydrationError = previousHydrationError;
    this.recompute(threadId);

    const promise = (async () => {
      try {
        await e.controller.hydrate(threadId);
        e.hydrationStatus = "ready";
        e.hydrationError = undefined;
      } catch (err) {
        if (httpStatus(err) === 404) {
          e.resolvedHydrationError = err;
          e.hydrationStatus = "ready";
          e.hydrationError = undefined;
        } else {
          e.hydrationStatus = "error";
          e.hydrationError = err;
          throw err;
        }
      } finally {
        e.hydrationPromise = undefined;
        this.recompute(threadId);
        // A queue parked behind an approval that was answered elsewhere can run now.
        this.drainQueued(threadId);
        // Its subscriber may have unmounted while hydration held the controller.
        this.disposeIdleController(threadId);
      }
    })();
    e.hydrationPromise = promise;
    return promise;
  }

  async send(
    threadId: string,
    text: string,
    model?: string,
    attachments?: AttachmentMeta[],
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && !attachments?.length) return;
    const e = this.entry(threadId);
    const pending = {
      text: trimmed,
      ...(model ? { model } : {}),
      ...(attachments?.length ? { attachments } : {}),
    };
    // Ordinary input cannot resume HITL; retain it until the interrupt settles.
    const status = this.getSlice(threadId).status;
    if (
      status === "streaming" ||
      status === "interrupted" ||
      this.activeRunThreads.has(threadId) ||
      this.pendingRunThreadSet.has(threadId) ||
      e.queued.length > 0 ||
      this.activeRunThreads.size >= this.maxParallelRuns
    ) {
      e.queued.push(pending);
      this.recompute(threadId);
      this.drainQueued(threadId);
      return;
    }
    this.activeRunThreads.add(threadId);
    try {
      await this.submitTurn(e, trimmed, model, attachments);
    } finally {
      if (!e.runId && this.activeRunThreads.delete(threadId)) {
        this.pumpRunQueue();
      }
    }
  }

  private async submitTurn(
    e: ThreadEntry,
    text: string,
    model?: string,
    attachments?: AttachmentMeta[],
  ): Promise<void> {
    const configurable = { ...(model ? { model } : {}) };
    const bindDraft = e.needsInitialBinding;
    if (bindDraft) {
      e.needsInitialBinding = false;
      // The SDK hydrates explicit thread-id overrides before dispatch. A draft
      // has no server state yet, so let that one binding hydrate resolve locally.
      e.draftHydration.bypassStateRead = true;
    }
    const message = attachments?.length
      ? {
          role: "user" as const,
          parts: [
            ...(text ? [{ type: "text", text }] : []),
            ...attachments.map((a) => ({
              type: "file" as const,
              url: a.url,
              mediaType: a.mediaType,
              name: a.filename,
              sizeBytes: a.sizeBytes,
            })),
          ],
        }
      : { role: "user" as const, content: text };
    const options = {
      ...(Object.keys(configurable).length > 0 ? { config: { configurable } } : {}),
      ...(bindDraft ? { threadId: e.threadId } : {}),
    };
    try {
      await e.controller.submit(
        { messages: [message] },
        Object.keys(options).length > 0 ? options : undefined,
      );
    } finally {
      e.draftHydration.bypassStateRead = false;
    }
  }

  private async submitRetry(e: ThreadEntry, model?: string): Promise<void> {
    await e.controller.submit(
      { messages: [] },
      model ? { config: { configurable: { model } } } : undefined,
    );
  }

  private drainQueued(threadId: string): void {
    const e = this.entries.get(threadId);
    if (!e || e.queued.length === 0) return;
    if (e.steerCancellationPending) return;
    const status = this.getSlice(threadId).status;
    if (status === "streaming" || status === "interrupted") return;
    if (this.activeRunThreads.has(threadId)) return;
    if (!this.pendingRunThreadSet.has(threadId)) {
      this.pendingRunThreadSet.add(threadId);
      this.pendingRunThreads.push(threadId);
    }
    this.pumpRunQueue();
  }

  private pumpRunQueue(): void {
    while (
      this.activeRunThreads.size < this.maxParallelRuns &&
      this.pendingRunThreads.length > 0
    ) {
      const threadId = this.pendingRunThreads.shift();
      if (!threadId) return;
      this.pendingRunThreadSet.delete(threadId);
      const e = this.entries.get(threadId);
      if (!e || e.queued.length === 0 || this.activeRunThreads.has(threadId)) continue;
      const status = this.getSlice(threadId).status;
      if (
        e.steerCancellationPending ||
        status === "streaming" ||
        status === "interrupted"
      ) {
        continue;
      }
      const pending = e.queued.shift();
      if (!pending) continue;
      this.recompute(threadId);
      this.activeRunThreads.add(threadId);
      void this.submitQueuedTurn(threadId, e, pending);
    }
  }

  private async submitQueuedTurn(
    threadId: string,
    e: ThreadEntry,
    pending: QueuedSteer,
  ): Promise<void> {
    let failed = false;
    try {
      if (pending.retry) {
        await this.submitRetry(e, pending.model);
      } else {
        await this.submitTurn(
          e,
          pending.text,
          pending.model,
          pending.attachments,
        );
      }
    } catch (err) {
      failed = true;
      // Never discard input after a transient submit failure.
      e.queued.unshift(pending);
      this.recompute(threadId);
      console.error(`[stream] failed to submit queued turn for ${threadId}:`, err);
    } finally {
      if (!e.runId && this.activeRunThreads.delete(threadId)) {
        if (!failed) this.drainQueued(threadId);
        this.pumpRunQueue();
      }
    }
  }

  cancelQueued(threadId: string, index: number): void {
    const e = this.entries.get(threadId);
    if (!e || index < 0 || index >= e.queued.length) return;
    e.queued.splice(index, 1);
    this.recompute(threadId);
  }

  async steerNow(
    threadId: string,
    text: string,
    model?: string,
    attachments?: AttachmentMeta[],
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && !attachments?.length) return;
    const e = this.entry(threadId);
    const status = this.getSlice(threadId).status;
    if (status === "interrupted") {
      e.queued.push({
        text: trimmed,
        ...(model ? { model } : {}),
        ...(attachments?.length ? { attachments } : {}),
      });
      this.recompute(threadId);
      return;
    }
    if (status !== "streaming") {
      await this.send(threadId, trimmed, model, attachments);
      return;
    }
    e.queued.push({
      text: trimmed,
      ...(model ? { model } : {}),
      ...(attachments?.length ? { attachments } : {}),
    });
    this.recompute(threadId);
    // Temporary strict-cancel path. Exit criteria: replace this with
    // controller.stop() when it propagates server cancellation failures.
    e.steerCancellationPending = true;
    try {
      if (!e.runId) {
        throw new Error("cannot steer until the active run id is available");
      }
      await e.client.runs.cancel(threadId, e.runId, true);
      await e.controller.stop({ cancel: false });
    } catch (err) {
      e.steerCancellationPending = false;
      this.recompute(threadId);
      // Keep the steer queued. A later terminal event may drain it safely.
      throw err;
    }
    e.steerCancellationPending = false;
    this.activeRunThreads.delete(threadId);
    this.recompute(threadId);
    this.drainQueued(threadId);
    this.pumpRunQueue();
  }

  /** Re-runs the thread's unanswered turn from its checkpoint without adding a message. */
  async retry(threadId: string, model?: string): Promise<void> {
    const status = this.getSlice(threadId).status;
    if (
      status === "streaming" ||
      status === "interrupted" ||
      this.activeRunThreads.has(threadId) ||
      this.pendingRunThreadSet.has(threadId)
    ) {
      return;
    }
    const e = this.entry(threadId);
    if (e.queued.length > 0 || this.activeRunThreads.size >= this.maxParallelRuns) {
      if (!e.queued.some((q) => q.retry)) {
        e.queued.push({ text: QUEUED_RETRY_LABEL, retry: true, ...(model ? { model } : {}) });
        this.recompute(threadId);
      }
      this.drainQueued(threadId);
      return;
    }
    this.activeRunThreads.add(threadId);
    try {
      await this.submitRetry(e, model);
    } finally {
      if (!e.runId && this.activeRunThreads.delete(threadId)) {
        this.pumpRunQueue();
      }
    }
  }

  async stop(threadId: string): Promise<void> {
    const e = this.entries.get(threadId);
    if (!e) return;
    try {
      if (e.runId) {
        await e.client.runs.cancel(threadId, e.runId, true);
      } else {
        // Hydration can observe an active run without learning its run ID.
        await this.apiClient.stopRun(threadId);
      }
      await e.controller.stop({ cancel: false });
    } catch (error) {
      // Keep the loading state truthful when the server misses its cancellation
      // deadline; a later terminal event can still settle the controller.
      console.error(`[stream] failed to stop run for ${threadId}:`, error);
    }
    this.recompute(threadId);
  }

  async decide(
    threadId: string,
    interruptId: string,
    decision: HitlDecision,
    editedArgs?: unknown,
    editedName?: string,
    message?: string,
  ): Promise<void> {
    const e = this.entries.get(threadId);
    if (!e) return;
    const count = e.pendingInterruptCount ?? 1;
    // The middleware rejects a batch whose decision count does not match.
    const command = buildBatchResumeCommand(interruptId, decision, count, editedArgs, editedName, message);
    e.respondsInFlight++;
    try {
      await e.controller.respond(command, { interruptId, namespace: [] });
    } finally {
      e.respondsInFlight--;
      // The pane may have closed while the answer was being sent.
      this.disposeIdleController(threadId);
    }
  }

  openSubagentTranscript(threadId: string, delegationId: string): SubagentTranscriptHandle | null {
    const e = this.entries.get(threadId);
    if (!e) return null;
    const snap = e.controller.subagentStore.getSnapshot().get(delegationId);
    if (!snap) return null;
    const listeners = new Set<() => void>();
    let projection: {
      store: {
        subscribe: (listener: () => void) => () => void;
        getSnapshot: () => unknown;
      };
      release: () => void;
    } | undefined;
    let unsubscribeProjection: (() => void) | undefined;
    let released = false;
    // useSyncExternalStore requires stable snapshots between actual updates.
    let lastRaw: unknown;
    let lastFolded: UIMessageLike[] = [];
    const notify = () => {
      for (const listener of listeners) listener();
    };
    void e.controller.resolveSubagentNamespace(delegationId)
      .catch(() => {
        // Fall back to the latest known namespace when history lookup fails.
      })
      .then(() => {
        if (released || this.entries.get(threadId) !== e) return;
        const resolved = e.controller.subagentStore.getSnapshot().get(delegationId);
        if (!resolved) return;
        const acquired = e.controller.registry.acquire(messagesProjection(resolved.namespace));
        projection = acquired;
        unsubscribeProjection = acquired.store.subscribe(notify);
        notify();
      });
    return {
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getMessages: () => {
        const raw = projection?.store.getSnapshot();
        if (raw === undefined) return lastFolded;
        if (raw !== lastRaw) {
          lastRaw = raw;
          lastFolded = messagesToUI(raw as unknown as RawMessage[]);
        }
        return lastFolded;
      },
      release: () => {
        if (released) return;
        released = true;
        unsubscribeProjection?.();
        projection?.release();
        listeners.clear();
      },
    };
  }
}

function taskCallBatches(messages: RawMessage[]): Map<string, string> {
  const byCallId = new Map<string, string>();
  for (const m of messages) {
    const kw = (m as { kwargs?: RawMessage }).kwargs ?? m;
    const calls = m.tool_calls ?? kw.tool_calls ?? [];
    const rawId = m.id ?? kw.id;
    const msgId = Array.isArray(rawId) ? rawId.join("/") : rawId;
    if (!msgId || calls.length === 0) continue;
    for (const c of calls) {
      if (c.name === "task" && typeof c.id === "string") byCallId.set(c.id, msgId);
    }
  }
  return byCallId;
}

function taskCallErrors(messages: RawMessage[]): Map<string, string> {
  const errors = new Map<string, string>();
  for (const m of messages) {
    const kw = (m as { kwargs?: RawMessage }).kwargs ?? m;
    const callId = m.tool_call_id ?? kw.tool_call_id;
    const status = m.status ?? kw.status;
    if (typeof callId !== "string" || status !== "error") continue;
    const content = m.content ?? kw.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                part && typeof part === "object" && "text" in part
                  ? String(part.text ?? "")
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : "";
    errors.set(callId, text || "Delegated task failed.");
  }
  return errors;
}

function sliceEqual(a: ProtocolThreadSlice, b: ProtocolThreadSlice): boolean {
  return (
    a.status === b.status &&
    a.errorText === b.errorText &&
    a.errorCode === b.errorCode &&
    a.blankTurn === b.blankTurn &&
    a.retryingCutOff === b.retryingCutOff &&
    a.runId === b.runId &&
    a.attached === b.attached &&
    a.hydrationStatus === b.hydrationStatus &&
    a.hydrationError === b.hydrationError &&
    a.usage === b.usage &&
    a.queued === b.queued &&
    a.messages === b.messages &&
    a.delegations === b.delegations
  );
}

/** `next`, reusing `prev` or its elements wherever their content is unchanged. */
function shareArray<T>(prev: T[], next: T[]): T[] {
  let changed = prev.length !== next.length;
  const shared = next.map((item, i) => {
    if (i < prev.length && plainDataEqual(prev[i], item)) return prev[i]!;
    changed = true;
    return item;
  });
  return changed ? shared : prev;
}

/** Content equality under JSON semantics, without serializing either side. */
function plainDataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => plainDataEqual(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return JSON.stringify(a) === JSON.stringify(b);
  const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
  const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
  return aKeys.length === bKeys.length && aKeys.every((key) => Object.hasOwn(b, key) && plainDataEqual(a[key], b[key]));
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function httpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function surfacedMessage(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return errorMessage(error) ?? String(error);
}

export const protocolStreamStore = new ProtocolStreamStore();
